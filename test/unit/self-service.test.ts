import { describe, expect, it } from 'vitest';
import { SEED } from '../../src/store/seed.js';
import {
  CODE_TTL_MS,
  checkCode,
  defaultDisplayName,
  generateCode,
  hashCode,
  isPasswordResetEnabled,
  isPlausibleEmail,
  normalizeEmail,
  validatePassword,
  type SelfServiceState,
} from '../../src/identity/selfService.js';
import {
  renderAccountPicker,
  renderNewPassword,
  renderPasswordForm,
  renderSelfServiceEmail,
  renderSignUpExists,
  renderSignUpProfile,
  type ProfileField,
  renderVerifyCode,
} from '../../src/identity/signinPage.js';
import type { User } from '../../src/store/types.js';

const base = {
  actionPath: '/t/oauth2/v2.0/authorize',
  signedState: 'payload.sig',
  appName: 'App',
  continueTo: 'https://app.test/cb',
  tenantId: 't',
  issuer: 'https://login.test/t/v2.0',
  flow: 'signup' as const,
};

const user: User = {
  id: 'u1',
  tenantId: 't',
  userPrincipalName: 'a@x.test',
  displayName: 'A User',
  givenName: 'A',
  surname: 'User',
  mail: 'a@x.test',
  accountEnabled: true,
  hasPassword: true,
  customAttributes: {},
  createdAt: 0,
};

describe('code generation, hash and expiry', () => {
  it('generates 6-digit numeric codes', () => {
    for (let i = 0; i < 200; i++) expect(generateCode()).toMatch(/^\d{6}$/);
  });

  it('hashes with SHA-256 (hex), bound to flow and e-mail', () => {
    const h = hashCode('signup', 'a@x.test', '123456');
    expect(h).toMatch(/^[0-9a-f]{64}$/);
    expect(hashCode('signup', 'b@x.test', '123456')).not.toBe(h);
    expect(hashCode('signup', 'a@x.test', '123457')).not.toBe(h);
  });

  const state = (now: number): SelfServiceState => ({
    flow: 'signup',
    fid: 'f1',
    email: 'a@x.test',
    exp: now + 900_000,
    step: 'code',
    codeHash: hashCode('signup', 'a@x.test', '123456'),
    codeExp: now + CODE_TTL_MS,
  });

  it('accepts the right code (whitespace tolerated), rejects a wrong one', () => {
    expect(checkCode(state(0), '123456', 1)).toBe('ok');
    expect(checkCode(state(0), ' 123456 ', 1)).toBe('ok');
    expect(checkCode(state(0), '654321', 1)).toBe('wrong');
    expect(checkCode(state(0), '', 1)).toBe('wrong');
  });

  it('expires the code after 10 minutes', () => {
    expect(CODE_TTL_MS).toBe(600_000);
    expect(checkCode(state(0), '123456', CODE_TTL_MS)).toBe('ok');
    expect(checkCode(state(0), '123456', CODE_TTL_MS + 1)).toBe('expired');
  });
});

describe('password policy', () => {
  it('requires at least 8 characters', () => {
    expect(validatePassword('1234567', '1234567')).toMatch(/at least 8/);
    expect(validatePassword(SEED.userPassword, SEED.userPassword)).toBeNull();
  });
  it('requires at most 256 characters', () => {
    const long = SEED.userPassword.padEnd(257, 'a');
    expect(validatePassword(long, long)).toBe('Password must be at most 256 characters.');
  });
  it('requires 3 of the 4 character classes', () => {
    expect(validatePassword('12345678', '12345678')).toBe(
      'Password must contain 3 of the following: a lowercase letter, an uppercase letter, a number, a symbol.',
    );
  });
  it('requires the confirmation to match', () => {
    expect(validatePassword(SEED.userPassword, `${SEED.userPassword}x`)).toMatch(/do not match/);
  });
});

describe('isPasswordResetEnabled', () => {
  it('needs password mode and PASSWORD_RESET', () => {
    expect(isPasswordResetEnabled({ requirePassword: true, passwordReset: true })).toBe(true);
    expect(isPasswordResetEnabled({ requirePassword: true, passwordReset: false })).toBe(false);
    expect(isPasswordResetEnabled({ requirePassword: false, passwordReset: true })).toBe(false);
    expect(isPasswordResetEnabled({ requirePassword: false, passwordReset: false })).toBe(false);
  });
});

describe('helpers', () => {
  it('normalizes and validates e-mail', () => {
    expect(normalizeEmail('  A@X.Test ')).toBe('a@x.test');
    expect(isPlausibleEmail('a@x.test')).toBe(true);
    expect(isPlausibleEmail('a x@x.test')).toBe(false);
    expect(isPlausibleEmail('nope')).toBe(false);
    expect(isPlausibleEmail('a@@x')).toBe(false);
  });
  it('defaults the display name to "given surname"', () => {
    expect(defaultDisplayName('Ada', 'Lovelace')).toBe('Ada Lovelace');
  });
});

describe('sign-in renderers: create link', () => {
  it('shows the link only when selfServiceSignUp is on (picker + password form)', () => {
    const picker = { ...base, users: [user] };
    expect(renderAccountPicker(picker)).not.toContain('Create one');
    expect(renderAccountPicker({ ...picker, selfServiceSignUp: true })).toContain(
      'data-testid="el-create-account"',
    );
    expect(renderPasswordForm(base)).not.toContain('Create one');
    expect(renderPasswordForm({ ...base, selfServiceSignUp: true })).toContain(
      'name="__el_flow" value="signup"',
    );
  });

  it('with the flag off, emits none of the new markup, fields or styles', () => {
    const markers = [
      '__el_flow',
      '__el_ss',
      'el-create-account',
      'No account?',
      'Create one',
      'linkbtn',
      'altform',
      'simmail',
      'button.secondary',
    ];
    const pages = [
      renderPasswordForm({ ...base, selfServiceSignUp: false }),
      renderPasswordForm(base),
      renderAccountPicker({ ...base, users: [user], selfServiceSignUp: false }),
      renderAccountPicker({ ...base, users: [user] }),
    ];
    for (const html of pages) {
      expect(html).toContain('Sign in');
      for (const marker of markers) expect(html, marker).not.toContain(marker);
    }
  });

  it('escapes the e-mail hint carried by the link', () => {
    const html = renderPasswordForm({
      ...base,
      selfServiceSignUp: true,
      username: '"><script>x</script>',
    });
    expect(html).not.toContain('<script>x</script>');
    expect(html).toContain('&quot;&gt;&lt;script&gt;');
  });
});

const textField = (inputName: string, label: string, value = ''): ProfileField => ({
  inputName,
  label,
  kind: 'text',
  required: true,
  value,
});

describe('self-service renderers', () => {
  const evil = '<img src=x onerror=alert(1)>"\'';
  const o = { ...base, ss: 'ss.sig', email: evil };

  it('escape every echoed value', () => {
    for (const html of [
      renderSelfServiceEmail(o),
      renderSignUpExists(o),
      renderVerifyCode({ ...o, code: '123456', error: evil }),
      renderSignUpProfile({
        ...o,
        error: evil,
        fields: [textField('__el_given', 'Given name', evil), textField('__el_surname', 'S', evil)],
        askPassword: true,
      }),
    ]) {
      expect(html).not.toContain('<img src=x');
      expect(html).toContain('&lt;img src=x');
    }
  });

  it('shows the code only in the labelled simulated e-mail panel', () => {
    const withCode = renderVerifyCode({ ...o, email: 'a@x.test', code: '042042' });
    expect(withCode).toContain('Simulated e-mail');
    expect(withCode).toContain('does not send e-mail');
    expect(withCode).toContain('data-testid="el-simulated-code">042042<');
    expect(withCode).toContain('Resend code');
    expect(renderVerifyCode({ ...o, email: 'a@x.test' })).not.toContain('el-simulated-code');
  });

  it('asks for a password only in password mode', () => {
    const p = { ...o, email: 'a@x.test', fields: [textField('__el_given', 'Given name')] };
    expect(renderSignUpProfile({ ...p, askPassword: false })).not.toContain('__el_newpassword');
    const withPw = renderSignUpProfile({ ...p, askPassword: true });
    expect(withPw).toContain('__el_newpassword');
    expect(withPw).toContain('__el_confirm');
  });

  it('carries the signed states and the flow marker on every form', () => {
    const html = renderSignUpProfile({
      ...o,
      email: 'a@x.test',
      fields: [],
      askPassword: false,
    });
    expect(html).toContain('name="__el_state" value="payload.sig"');
    expect(html).toContain('name="__el_ss" value="ss.sig"');
    expect(html).toContain('name="__el_flow" value="signup"');
  });
});

describe('password-reset renderers', () => {
  const reset = { ...base, flow: 'reset' as const };

  it('shows "Forgot password?" only when passwordReset is on', () => {
    expect(renderPasswordForm(base)).not.toContain('Forgot password?');
    const on = renderPasswordForm({ ...base, passwordReset: true });
    expect(on).toContain('data-testid="el-forgot-password"');
    expect(on).toContain('name="__el_flow" value="reset"');
  });

  it('with the flag off, the password form has none of the reset markup', () => {
    for (const html of [
      renderPasswordForm({ ...base, passwordReset: false }),
      renderPasswordForm(base),
    ]) {
      for (const marker of [
        'Forgot password',
        'el-forgot-password',
        'value="reset"',
        '__el_flow',
        'linkbtn',
        'altform',
      ]) {
        expect(html, marker).not.toContain(marker);
      }
    }
  });

  it('puts the forgot link after the sign-in button so Enter still signs in', () => {
    const html = renderPasswordForm({ ...base, passwordReset: true });
    expect(html.indexOf('>Sign in</button>')).toBeLessThan(html.indexOf('Forgot password?'));
  });

  it('renders the reset email and new-password pages with the reset flow marker, escaped', () => {
    const evil = '<b>"x"</b>';
    const email = renderSelfServiceEmail({ ...reset, email: evil, error: evil });
    expect(email).toContain('Reset password');
    expect(email).toContain('name="__el_flow" value="reset"');
    expect(email).not.toContain('<b>');
    const pw = renderNewPassword({ ...reset, ss: 'a.b', email: evil, error: evil });
    expect(pw).toContain('name="__el_newpassword"');
    expect(pw).toContain('name="__el_confirm"');
    expect(pw).toContain('name="__el_ss_step" value="password"');
    expect(pw).not.toContain('<b>');
  });
});

describe('sign-up profile fields', () => {
  const o = { ...base, ss: 'ss.sig', email: 'a@x.test', askPassword: false };

  it('renders text, checkbox and number inputs with required markers', () => {
    const html = renderSignUpProfile({
      ...o,
      fields: [
        {
          inputName: '__el_attr_Company',
          label: 'Company',
          kind: 'text',
          required: true,
          value: 'Acme',
        },
        {
          inputName: '__el_attr_Terms',
          label: 'Accept terms',
          kind: 'checkbox',
          required: true,
          value: '',
          checked: true,
        },
        {
          inputName: '__el_attr_Points',
          label: 'Points',
          kind: 'number',
          required: false,
          value: '4',
        },
      ],
    });
    expect(html).toMatch(
      /<input id="el-f-0" type="text" name="__el_attr_Company"[^>]* required value="Acme"/,
    );
    expect(html).toMatch(/type="checkbox" name="__el_attr_Terms" value="true" checked required/);
    expect(html).toMatch(/type="number" step="1" name="__el_attr_Points"[^>]* value="4"/);
    expect(html).toContain('class="req"');
    expect(html.match(/class="req"/g)).toHaveLength(2);
  });
});
