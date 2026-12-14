/**
 * What to do about HTTPS a capture could not read, from how the session's device trusted the
 * Node's capture CA (`Session.capture_ca`, docs/adr/0034). `command`, when there is one, is shown
 * as code between `lead` and `rest`.
 */
export interface CaptureHint {
  lead: string;
  command?: string;
  rest?: string;
}

const APP_TRUSTS_USER_CAS =
  'an app reads through it only when its debug build trusts user certificates (debug-overrides in its network security config). Release builds and apps that pin their certificates stay unread.';

const GENERAL: CaptureHint = {
  lead: 'Install the CA certificate on the phone and let the app trust user certificates in its network security config. A rooted emulator below Android 14 trusts it on its own, so there an app that still refuses it pins its certificates.',
};

/** A serial put into a command only when it is plain: never words a shell would read, or an option. */
const PLAIN_SERIAL = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/;

const HINTS: Record<string, (udid: string) => CaptureHint> = {
  real_device: (udid) => ({
    lead: 'This phone is not set up for capture. On its Node, run',
    command: `xenon-node android-capture-setup --serial ${PLAIN_SERIAL.test(udid) ? udid : '<serial>'}`,
    rest: `once and follow the steps it prints. Chrome then reads through the lab’s certificate; ${APP_TRUSTS_USER_CAS}`,
  }),
  user_ca: () => ({
    lead: `This phone trusts the lab’s certificate as a user certificate. Chrome reads through it; ${APP_TRUSTS_USER_CAS}`,
  }),
  ios_profile: () => ({
    lead: 'On the iPhone, check the lab’s certificate is turned on in Settings › General › About › Certificate Trust Settings. An app that still refuses it pins its certificates.',
  }),
  installed: () => ({
    lead: 'This emulator trusts the lab’s certificate, so an app that still refuses it pins its certificates.',
  }),
  android_14_or_later: () => ({
    lead: 'Android 14 and later keep the system certificates read-only, so the Node could not add the lab’s certificate to this emulator. Use an emulator below Android 14 with root, or install the certificate as a user certificate and let the app’s debug build trust user certificates.',
  }),
  no_root: () => ({
    lead: 'The Node could not add the lab’s certificate to this emulator without root. Use an image with root (Google APIs, not Google Play), or install the certificate as a user certificate and let the app’s debug build trust user certificates.',
  }),
  install_failed: () => ({
    lead: 'The Node could not add the lab’s certificate to this emulator this time. Start the session again.',
  }),
};

export function captureHint(captureCa: string | null | undefined, udid: string): CaptureHint {
  const hint =
    captureCa && Object.prototype.hasOwnProperty.call(HINTS, captureCa) ? HINTS[captureCa] : null;
  return hint ? hint(udid) : GENERAL;
}
