import { createInterface } from 'node:readline/promises';
import { StringDecoder } from 'node:string_decoder';
import { stdin, stdout } from 'node:process';
import { loginUser, registerUser } from './user-auth.mjs';
import { createWixAdminClient } from './wix-admin.mjs';
import { logoutUserSession, validateUserSession } from './user-sessions.mjs';

const usage = [
  'Usage:',
  '  npm run test:auth -- register',
  '  npm run test:auth -- register --apply',
  '  npm run test:auth -- login',
  '',
  'Registration is dry-run by default; --apply creates a real user.',
  'Login creates, validates, and logs out a session without displaying its token.',
].join('\n');

function promptLine(question) {
  const readline = createInterface({ input: stdin, output: stdout });
  return readline.question(question).finally(() => readline.close());
}

function promptPassword() {
  if (!stdin.isTTY || typeof stdin.setRawMode !== 'function') {
    throw new Error('Password input requires an interactive terminal.');
  }

  return new Promise((resolve, reject) => {
    const decoder = new StringDecoder('utf8');
    let password = '';

    const cleanup = () => {
      stdin.off('data', onData);
      stdin.setRawMode(false);
      stdin.pause();
    };

    const onData = (chunk) => {
      for (const character of decoder.write(chunk)) {
        if (character === '\u0003' || character === '\u0004') {
          cleanup();
          stdout.write('\n');
          reject(new Error('Password input cancelled.'));
          return;
        }

        if (character === '\r' || character === '\n') {
          cleanup();
          stdout.write('\n');
          resolve(password);
          return;
        }

        if (character === '\b' || character === '\u007f') {
          password = Array.from(password).slice(0, -1).join('');
        } else if (character.codePointAt(0) >= 0x20) {
          password += character;
        }
      }
    };

    stdout.write('Password (input hidden): ');
    stdin.setRawMode(true);
    stdin.on('data', onData);
    stdin.resume();
  });
}

async function main() {
  const [action, ...args] = process.argv.slice(2);
  const apply = args.includes('--apply');

  if (
    (action !== 'register' && action !== 'login')
    || args.some((argument) => argument !== '--apply')
    || (action === 'login' && apply)
  ) {
    throw new Error(usage);
  }

  const email = await promptLine('Email: ');
  let password = await promptPassword();

  try {
    const client = createWixAdminClient();

    if (action === 'register') {
      const result = await registerUser({ client, email, password, apply });
      if (result.created) {
        console.log('Registration successful.');
      } else {
        console.log('DRY RUN: registration validated; no user was inserted.');
        console.log('Pass --apply only after approving creation of a real user.');
      }
      return;
    }

    const session = await loginUser({ client, email, password });
    if (!session) {
      console.error('Login failed: invalid credentials or inactive account.');
      process.exitCode = 1;
      return;
    }

    let loggedOut = false;
    try {
      const validatedSession = await validateUserSession(session.token, { client });
      if (!validatedSession || validatedSession.userId !== session.userId) {
        throw new Error('The newly created session could not be validated.');
      }

      loggedOut = await logoutUserSession(session.token, { client });
      if (!loggedOut) {
        throw new Error('The session could not be logged out.');
      }

      if (await validateUserSession(session.token, { client })) {
        throw new Error('The logged-out session is still valid.');
      }

      console.log('Login successful; session created, validated, and logged out.');
    } finally {
      if (!loggedOut) {
        await logoutUserSession(session.token, { client });
      }
      session.token = '';
    }
  } finally {
    password = '';
  }
}

main().catch((error) => {
  const message = error instanceof Error ? error.message : 'Unexpected error; details omitted.';
  console.error(`User authentication test failed: ${message}`);
  process.exitCode = 1;
});
