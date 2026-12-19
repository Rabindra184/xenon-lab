"""One isolation round on an Android device (docs/acceptance/2026-12-19-device-isolation-plan.md).

User A leaves markers and ends as asked, user B is already waiting, then B looks for them.

  android_round.py <udid> <ending> --state DIR [--empty]

DIR holds key-a, key-b (0600) and keep.txt, the app ids that must survive, one per line.
Endings: client (A ends it), expire (A goes quiet), node-kill (kill -9 of the Node), manual (the
operator does something, then A goes quiet), unplug-session and unplug-cleanup (spoken prompts say
when to pull the cable and put it back), fail (cleanup cannot clear the probe until the phone is
unquarantined by an admin; needs the Node on `adb-refuses-clear.sh`). Prints one JSON line. Other content is only compared
with the marker in memory, never printed.
"""
import argparse, atexit, base64, http.server, json, os, re, secrets, subprocess, sys, threading, time
import urllib.error, urllib.request
from pathlib import Path

HUB = os.environ.get('XENON_HUB', 'http://localhost:4723')
HERE = Path(__file__).parent
APK = HERE / 'android/app/build/outputs/apk'
BASE, SESSION = 'iso.probe.base', 'iso.probe.session'
PROBES = {BASE, SESSION}
SHARED = '/sdcard/Download/xenon-iso.txt'

p = argparse.ArgumentParser()
p.add_argument('udid'); p.add_argument('ending', choices=['client', 'expire', 'node-kill', 'manual', 'fail', 'unplug-session', 'unplug-cleanup'])
p.add_argument('--state', required=True); p.add_argument('--empty', action='store_true')
p.add_argument('--no-session-app', action='store_true', help='skip the install, which Play Protect may hold for an answer')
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


adb = lambda *x, **k: sh('adb', '-s', a.udid, *x, **k)
# Appium's and Xenon's helpers come and go with sessions, and cleanup never touches them.
HELPERS = ('io.appium.', 'dev.xenon.')


def apps():
    listed = adb('shell', 'pm', 'list', 'packages', '-3').splitlines()
    return {l[8:].strip() for l in listed if l.startswith('package:') and not l[8:].startswith(HELPERS)}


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
        caps = {'platformName': 'Android', 'appium:automationName': 'UiAutomator2', 'appium:noReset': True,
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

    def probe(self, package, *extras):
        self.must('mobile: startActivity', component=f'{package}/iso.probe.MainActivity', extras=list(extras))
        for _ in range(80):
            code, r = self.call('POST', self.path + '/element', {'using': 'xpath', 'value': f'//*[@package="{package}" and @content-desc="report"]'})
            if code == 200:
                code, t = self.call('GET', self.path + '/element/' + next(iter(r['value'].values())) + '/text')
                if code == 200 and t['value'].startswith('{'): return json.loads(t['value'])
            time.sleep(0.5)
        raise SystemExit(f'{package} showed no report')

    def visit(self):
        """Opens the test page in Chrome and answers the marker cookie Chrome sent, if any."""
        seen.clear()
        adb('reverse', f'tcp:{PORT}', f'tcp:{PORT}')
        self.must('mobile: deepLink', url=f'http://localhost:{PORT}/{self.name}/{marker}', package='com.android.chrome')
        for _ in range(60):
            if seen: return seen[0]
            time.sleep(0.5)
        return None

    def clipboard(self):
        code, r = self.run('mobile: getClipboard', contentType='plaintext')
        return base64.b64decode(r['value']).decode(errors='replace') == marker if code == 200 else f'not read ({code})'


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


server = http.server.ThreadingHTTPServer(('127.0.0.1', PORT), Page)
threading.Thread(target=server.serve_forever, daemon=True).start()

env = Path(os.path.expanduser('~/.xenon/node.env')).read_text()
kept = re.search(r"^XENON_CLEANUP_KEEP='?([^'\n]*)", env, re.M)[1]
if (kept == '*') != a.keep_all: raise SystemExit('STOP: the Node\'s keep list is not the one this round expects')
if not a.keep_all and set(kept.split(',')) != keep: raise SystemExit('STOP: node.env and keep.txt differ')
guard('the start')
before = apps()
setting = lambda: adb('shell', 'settings', 'get', 'system', 'font_scale').strip()
font = setting()
device = sql(f"select id from \"Device\" where udid='{a.udid}'")[0][0]
first = int(sql(f"select coalesce(max(id),0) from device_events where device_id='{device}'")[0][0])
A, B, out = User('a'), User('b'), {'device': a.udid, 'ending': a.ending, 'empty': a.empty, 'marker': marker}



@atexit.register
def let_go():
    """A round that stopped early leaves no session of A's holding the phone."""
    if 'final' in out or not hasattr(A, 'path'): return
    A.call('DELETE', A.path); say('stopped early: ended A; its session gets a normal cleanup')
    if hasattr(B, 'path'): B.call('DELETE', B.path)
    adb('shell', 'rm', '-f', SHARED, ok=False)


A.start(); say('A has the phone')
if not a.empty:
    planted = A.probe(BASE, ['s', 'plant', marker])
    if not a.no_session_app:
        A.must('mobile: installApp', appPath=str((APK / 'session/debug/app-session-debug.apk').resolve()))
        A.probe(SESSION, ['s', 'plant', marker])
    A.must('mobile: setClipboard', content=base64.b64encode(marker.encode()).decode(), contentType='plaintext')
    copied = A.clipboard()
    adb('shell', f'echo {marker} > {SHARED}')
    A.visit(); cookie = A.visit() or ''
    code, r = A.call('POST', f'/xenon/api/v1/sessions/{A.hub_id}/device-config', {'fontScale': 1.3})
    out['planted'] = {**{k: v == marker for k, v in planted.items()}, 'clipboard': copied, 'cookie': marker in cookie, 'font': setting() == '1.3', 'font_status': code}
    adb('forward', f'tcp:{PORT + 10000}', f'tcp:{PORT + 10000}')
    A.probe(BASE)
    code, _ = A.call('POST', A.path + '/orientation', {'orientation': 'LANDSCAPE'}); out['planted']['landscape'] = code == 200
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
            prompt('Get ready. Hold the Galaxy cable. In ten seconds I will ask you to pull it'); time.sleep(14)
            slow.touch(); A.call('DELETE', A.path); until('cleanup', 60, lambda: now()[0] == 'CLEANUP')
        for _ in range(30):  # a cleanup that ended before the cable came out makes the round worthless
            prompt('Unplug the Galaxy now')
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
        prompt('Plug the Galaxy in again, and unlock it')
        try: until('the replug', 20, lambda: now()[1] == 'CONNECTED'); break
        except SystemExit: pass
    else: raise SystemExit('the Galaxy was not plugged in again')
elif a.ending == 'manual': say('OPERATOR: do it now')
elif a.ending == 'fail':
    flag = Path(state, 'refuse-clear'); flag.touch()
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
        front = B.must('mobile: getCurrentPackage')
        shared = adb('shell', f'cat {SHARED} 2>/dev/null', ok=False)
        seen_b = B.probe(BASE) if BASE in after else {}
        out['found'] = {**{'base_' + k: v == marker for k, v in seen_b.items()}, 'base_installed': BASE in after,
                        'session_app': 'not installed this round' if a.no_session_app else SESSION in after, 'clipboard': B.clipboard(), 'shared_file': marker in shared,
                        'font_back': setting() == font, 'probe_in_front': front in PROBES,
                        'landscape': B.call('GET', B.path + '/orientation')[1].get('value') == 'LANDSCAPE',
                        'forward': f'tcp:{PORT + 10000}' in sh('adb', 'forward', '--list'), 'reverse': f'tcp:{PORT}' in adb('reverse', '--list')}
        out['found']['cookie'] = marker in (B.visit() or '')
        B.probe(BASE, ['s', 'wipe', '1']); adb('shell', 'rm', '-f', SHARED); adb('reverse', '--remove', f'tcp:{PORT}', ok=False)
finally:
    guard('the end of B'); B.call('DELETE', B.path)
for _ in range(240):
    s = sql(f"select lifecycle_state from \"Device\" where id='{device}'")[0][0]
    if s in ('AVAILABLE', 'QUARANTINED'): break
    time.sleep(1)
out['final'] = s; out['owner_apps_same_after'] = apps() - PROBES == before - PROBES
print(json.dumps(out))
