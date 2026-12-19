"""One isolation round on an iPhone (docs/acceptance/2026-12-19-device-isolation-plan.md).

User A leaves markers and ends as asked, user B is already waiting, then B looks for them.

  ios_round.py <udid> <ending> --state DIR [--empty]

DIR holds key-a, key-b (0600) and keep.txt, the app ids that must survive, one per line.
Endings: client (A ends it), expire (A goes quiet), node-kill (kill -9 of the Node), manual (the
operator does something, then A goes quiet), unplug-session and unplug-cleanup (spoken prompts say
when to pull the cable and put it back), fail (cleanup cannot remove the probe until the phone is
unquarantined by an admin; needs the Node on `installer-refuses.sh` and --session-app). Prints one JSON line. Other content is only compared
with the marker in memory, never printed.
"""
import argparse, atexit, http.server, json, os, plistlib, re, secrets, subprocess, sys, tempfile, threading, time
import urllib.error, urllib.request
from pathlib import Path

HUB = os.environ.get('XENON_HUB', 'http://localhost:4723')
HERE = Path(__file__).parent
APP = HERE / 'ios/build/Build/Products/Debug-iphoneos/IsoProbe.app'
PROBE = 'com.jm7967fmbs.xenonisoprobe'
PROBES = {PROBE}

p = argparse.ArgumentParser()
p.add_argument('udid'); p.add_argument('ending', choices=['client', 'expire', 'node-kill', 'manual', 'fail', 'unplug-session', 'unplug-cleanup'])
p.add_argument('--state', required=True); p.add_argument('--empty', action='store_true')
p.add_argument('--session-app', action='store_true', help='user A installs the probe; else it is already there')
p.add_argument('--lan', help='this Mac as the phone reaches it, for the Safari cookie')
p.add_argument('--keep-all', action='store_true', help='the Node still keeps every app')
a = p.parse_args()
PORT = 8100 + sum(a.udid.encode()) % 800  # one per device, so two rounds can run side by side
state, marker = Path(a.state), 'xenon-iso-' + secrets.token_hex(6)
keep = set(Path(state, 'keep.txt').read_text().split())
say = lambda *m: print(time.strftime('%H:%M:%S'), *m, file=sys.stderr, flush=True)


def sh(*args, ok=True):
    r = subprocess.run(args, capture_output=True, text=True, timeout=60)
    if ok and r.returncode: raise SystemExit(f'{args[0]} failed: {r.stderr[:200]}')
    return r.stdout


def apps():
    with tempfile.NamedTemporaryFile() as f:
        subprocess.run(['ideviceinstaller', '-u', a.udid, 'list', '--user', '--xml'], stdout=f, stderr=subprocess.DEVNULL, check=True, timeout=90)
        f.seek(0)
        found = {x['CFBundleIdentifier'] for x in plistlib.load(f)}
    if len(found) < 3: raise SystemExit('STOP: the app list is too short to be true')
    return {x for x in found if not x.endswith('.xctrunner')}


touch = lambda: sh('ideviceinfo', '-u', a.udid, '-q', 'com.apple.Accessibility', '-k', 'AssistiveTouchEnabledByiTunes').strip()


def guard(where):
    """Nothing but the probes may be at cleanup's mercy."""
    strangers = apps() - keep - PROBES
    if strangers: raise SystemExit(f'STOP at {where}: not on the keep list: {sorted(strangers)}')


def sql(q):
    user = sh('docker', 'exec', 'docker-postgres-1', 'printenv', 'POSTGRES_USER').strip()
    return [l.split('|') for l in sh('docker', 'exec', 'docker-postgres-1', 'psql', '-U', user, '-AtF|', '-c', q).splitlines() if l]


class User:
    def __init__(self, name):
        self.name, self.key = name, Path(state, 'key-' + name).read_text().strip()

    def call(self, method, path, body=None, timeout=240):
        r = urllib.request.Request(HUB + path, method=method, data=None if body is None else json.dumps(body).encode(),
                                   headers={'X-Xenon-API-Key': self.key, 'Content-Type': 'application/json'})
        try:
            with urllib.request.urlopen(r, timeout=timeout) as x: code, raw = x.status, x.read()
        except urllib.error.HTTPError as e: code, raw = e.code, e.read()
        try: return code, json.loads(raw)
        except ValueError: return code, raw[:200].decode(errors='replace')

    def start(self):
        caps = {'platformName': 'iOS', 'appium:automationName': 'XCUITest', 'appium:noReset': True,
                'xenon:udids': [a.udid], 'xenon:name': f'isolation {self.name} {marker}', 'xenon:queueTimeoutMs': 3_000_000}
        code, r = self.call('POST', '/wd/hub/session', {'capabilities': {'alwaysMatch': caps}}, 3100)
        if code != 200: raise SystemExit(f'{self.name} got no session: {code} {json.dumps(r)[:300]}')
        self.id, self.started = r['value']['sessionId'], time.time()
        self.path = '/wd/hub/session/' + self.id
        # The Hub's own id for the session, which its REST routes take.
        self.hub_id = sql(f"select reason from device_events where device_id='{device}' and cause='lease.acquired' order by id desc limit 1")[0][0].split(':')[1]

    def run(self, script, **args):
        return self.call('POST', self.path + '/execute/sync', {'script': script, 'args': [args]})

    def must(self, script, **args):
        code, r = self.run(script, **args)
        if code != 200: raise SystemExit(f'{script}: {code} {json.dumps(r)[:300]}')
        return r['value']

    def probe(self, *arguments):
        self.must('mobile: terminateApp', bundleId=PROBE)
        self.must('mobile: launchApp', bundleId=PROBE, arguments=list(arguments))
        for _ in range(80):
            code, r = self.call('POST', self.path + '/element', {'using': 'accessibility id', 'value': 'report'})
            if code == 200:
                code, t = self.call('GET', self.path + '/element/' + next(iter(r['value'].values())) + '/text')
                if code == 200 and (t['value'] or '').startswith('{'): return json.loads(t['value'])
            time.sleep(0.5)
        raise SystemExit('the probe showed no report')

    def visit(self):
        """Opens the test page in Safari; the marker cookie it sent, '' for none, None if the page was not reached."""
        seen.clear()
        self.must('mobile: deepLink', url=f'http://{a.lan}:{PORT}/{self.name}/{marker}', bundleId='com.apple.mobilesafari')
        for _ in range(60):
            if seen: return seen[0]
            time.sleep(0.5)
        return None

    def clipboard(self):
        code, r = self.call('GET', f'/xenon/api/v1/sessions/{self.hub_id}/clipboard')
        return (r.get('text') == marker) if code == 200 else f'not read ({code})'


seen = []


class Page(http.server.BaseHTTPRequestHandler):
    def do_GET(self):
        mine = re.fullmatch(r'/([ab])/(xenon-iso-\w+)', self.path)
        self.send_response(200 if mine else 404)
        if mine:
            seen.append(self.headers.get('Cookie', ''))
            # B's visit also removes the cookie, so nothing stays in the owner's browser.
            age = 86400 if mine[1] == 'a' else 0
            self.send_header('Set-Cookie', f'xenon_iso={mine[2]}; Max-Age={age}; Path=/')
        self.end_headers(); self.wfile.write(b'xenon isolation test page')

    def log_message(self, *_): pass


server = http.server.ThreadingHTTPServer((a.lan or '127.0.0.1', PORT), Page)
threading.Thread(target=server.serve_forever, daemon=True).start()

env = Path(os.path.expanduser('~/.xenon/node.env')).read_text()
kept = re.search(r"^XENON_CLEANUP_KEEP='?([^'\n]*)", env, re.M)[1]
if (kept == '*') != a.keep_all: raise SystemExit('STOP: the Node\'s keep list is not the one this round expects')
if not a.keep_all and set(kept.split(',')) != keep: raise SystemExit('STOP: node.env and keep.txt differ')
guard('the start')
before = apps()
assistive = touch()
if a.session_app == (PROBE in before) and not a.empty: raise SystemExit('the probe is on the phone, or is not, against what this round needs')
device = sql(f"select id from \"Device\" where udid='{a.udid}'")[0][0]
first = int(sql(f"select coalesce(max(id),0) from device_events where device_id='{device}'")[0][0])
A, B, out = User('a'), User('b'), {'device': a.udid, 'ending': a.ending, 'empty': a.empty, 'marker': marker}



@atexit.register
def let_go():
    """A round that stopped early leaves no session of A's holding the phone."""
    if 'final' in out or not hasattr(A, 'path'): return
    A.call('DELETE', A.path); say('stopped early: ended A; its session gets a normal cleanup')
    if hasattr(B, 'path'): B.call('DELETE', B.path)


A.start(); say('A has the phone')
if not a.empty:
    if a.session_app: A.must('mobile: installApp', app=str(APP.resolve()))
    planted = A.probe('--plant', marker)
    out['planted'] = {k: v == marker for k, v in planted.items()}
    out['planted']['clipboard'] = A.clipboard()
    if a.lan: A.visit(); out['planted']['cookie'] = marker in (A.visit() or '')
    A.must('mobile: activateApp', bundleId=PROBE)
    code, _ = A.call('POST', A.path + '/orientation', {'orientation': 'LANDSCAPE'}); out['planted']['landscape'] = code == 200
    sh('pymobiledevice3', 'lockdown', 'assistive-touch', '--state', 'on', '--udid', a.udid)
    out['planted']['assistive_touch'] = touch() != assistive
    say('planted', out['planted'])
waiting = threading.Thread(target=B.start, daemon=True); waiting.start(); time.sleep(3)
guard('the end of A'); say('ending:', a.ending)
if a.ending == 'client': A.call('DELETE', A.path)
elif a.ending == 'node-kill':
    pid = re.search(r'\bpid = (\d+)', sh('launchctl', 'print', f'gui/{os.getuid()}/dev.xenon.node'))[1]
    os.kill(int(pid), 9)
elif a.ending.startswith('unplug'):
    now = lambda: sql(f"select lifecycle_state,connection_state from \"Device\" where id='{device}'")[0]
    leases = lambda: int(sql(f"select count(*) from device_leases where device_id='{device}' and released_at is null")[0][0])

    def until(what, limit, test):
        for _ in range(limit * 2):
            if test(): return
            time.sleep(0.5)
        raise SystemExit('gave up waiting for: ' + what)

    def prompt(text):
        say('OPERATOR:', text); subprocess.Popen(['say', text])

    slow = Path(state, 'slow-clear')
    try:
        if a.ending == 'unplug-cleanup':
            prompt('Get ready. Hold the iPhone cable. In ten seconds I will ask you to pull it'); time.sleep(14)
            slow.touch(); A.call('DELETE', A.path); until('cleanup', 60, lambda: now()[0] == 'CLEANUP')
        for _ in range(30):  # a cleanup that ended before the cable came out makes the round worthless
            prompt('Unplug the iPhone now')
            try: until('the unplug', 10, lambda: now()[1] == 'DISCONNECTED'); break
            except SystemExit:
                if a.ending == 'unplug-cleanup' and now()[0] != 'CLEANUP': raise SystemExit('the cleanup ended before the cable was pulled')
        else: raise SystemExit('the cable was not pulled')
        out['state_at_unplug'] = now()[0]; say('unplugged in', now()[0])
        prompt('Thank you. Keep it unplugged')
        until("the end of A's lease", 700, lambda: leases() == 0)
        time.sleep(20); out['b_waited_unplugged'] = not hasattr(B, 'id') and leases() == 0; out['state_unplugged'] = now()[0]
    finally: slow.unlink(missing_ok=True)
    for _ in range(60):  # said again every 20 s: the operator may have walked away
        prompt('Plug the iPhone in again, and unlock it')
        try: until('the replug', 20, lambda: now()[1] == 'CONNECTED'); break
        except SystemExit: pass
    else: raise SystemExit('the iPhone was not plugged in again')
elif a.ending == 'manual': say('OPERATOR: do it now')
elif a.ending == 'fail':
    flag = Path(state, 'refuse-remove'); flag.touch()
    try:
        A.call('DELETE', A.path)
        for _ in range(240):
            if sql(f"select lifecycle_state from \"Device\" where id='{device}'")[0][0] == 'QUARANTINED': break
            time.sleep(1)
        else: raise SystemExit('the failed cleanup did not quarantine the phone')
        time.sleep(20); out['b_waited_in_quarantine'] = not hasattr(B, 'id')
    finally: flag.unlink()
    say('OPERATOR: press Unquarantine for this device on the dashboard')
waiting.join(3100)
if not hasattr(B, 'id'): raise SystemExit('B never got the phone')
say('B has the phone')
try:
    out['events'] = [dict(zip(('at', 'kind', 'from', 'to', 'cause', 'reason'), e)) for e in sql(
        f"select to_char(occurred_at,'HH24:MI:SS.MS'),kind,from_state,to_state,cause,reason from device_events where device_id='{device}' and id>{first} order by id")]
    causes = [e['cause'] for e in out['events']]
    grants = [i for i, c in enumerate(causes) if c == 'lease.acquired']
    out['cleaned_before_b'] = len(grants) == 2 and {e['cause'] for e in out['events'][grants[0]:grants[1]] if e['to'] == 'AVAILABLE'} == {'cleanup.succeeded'}
    after = apps()
    out['owner_apps_same'] = after - PROBES == before - PROBES
    if not a.empty:
        front = B.must('mobile: activeAppInfo')['bundleId']
        out['found'] = {'app_installed': PROBE in after, 'probe_in_front': front in PROBES, 'clipboard': B.clipboard(), 'assistive_back': touch() == assistive,
                        'landscape': B.call('GET', B.path + '/orientation')[1].get('value') == 'LANDSCAPE'}
        # Installing the probe again shows whether its keychain item outlived the app.
        if PROBE not in after: B.must('mobile: installApp', app=str(APP.resolve()))
        out['found'].update({k: v == marker for k, v in B.probe().items()})
        if a.lan: c = B.visit(); out['found']['cookie'] = 'page not reached' if c is None else marker in c
        B.probe('--wipe')
finally:
    guard('the end of B'); B.call('DELETE', B.path)
for _ in range(240):
    s = sql(f"select lifecycle_state from \"Device\" where id='{device}'")[0][0]
    if s in ('AVAILABLE', 'QUARANTINED'): break
    time.sleep(1)
out['final'] = s; out['owner_apps_same_after'] = apps() - PROBES == before - PROBES
print(json.dumps(out))
