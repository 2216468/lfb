#!/usr/bin/env node
'use strict';
// User administration from the shell (works while the server is stopped; if the
// server is running, restart it afterwards so it re-reads users.json).
//
//   node server/cli.js add <username> [admin|user]   (prompts for password)
//   node server/cli.js passwd <username>
//   node server/cli.js role <username> <admin|user>
//   node server/cli.js delete <username>
//   node server/cli.js list
// Set LFB_PASSWORD to supply the password non-interactively.

const readline = require('node:readline');
const { loadConfig } = require('./config');
const { Store } = require('./store');
const { Users, UserError } = require('./auth');

function askHidden(prompt) {
  if (process.env.LFB_PASSWORD) return Promise.resolve(process.env.LFB_PASSWORD);
  return new Promise((resolve) => {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout, terminal: true });
    rl._writeToOutput = (s) => { if (s.includes(prompt)) process.stdout.write(s); };
    rl.question(prompt, (a) => { rl.close(); process.stdout.write('\n'); resolve(a); });
  });
}

async function main() {
  const [cmd, name, arg] = process.argv.slice(2);
  const config = loadConfig();
  const store = new Store(config.dataDir, config.runtime);
  const users = new Users(store);
  try {
    switch (cmd) {
      case 'add': {
        const pw = await askHidden(`Password for ${name}: `);
        users.create(name, pw, arg || 'user');
        console.log(`Created ${arg || 'user'} "${name}".`);
        break;
      }
      case 'passwd': {
        const pw = await askHidden(`New password for ${name}: `);
        users.setPassword(name, pw);
        console.log('Password updated.');
        break;
      }
      case 'role': users.update(name, { role: arg }); console.log(`${name} is now ${arg}.`); break;
      case 'delete': users.remove(name); console.log(`Deleted ${name}.`); break;
      case 'list':
        for (const u of users.list()) console.log(`${u.username.padEnd(24)} ${u.role.padEnd(6)} ${u.disabled ? 'disabled' : ''}`);
        break;
      default:
        console.log('Usage: node server/cli.js <add|passwd|role|delete|list> [username] [arg]');
        process.exitCode = 2;
    }
    store.flushAll();
  } catch (e) {
    if (e instanceof UserError) { console.error('Error:', e.message); process.exitCode = 1; }
    else throw e;
  }
}

main();
