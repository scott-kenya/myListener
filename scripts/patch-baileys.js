/**
 * Guarded compatibility patch for @whiskeysockets/baileys 7.0.0-rc14.
 *
 * Upstream issue: WhiskeySockets/Baileys#2901
 * - Do not force-recreate every LID session during ordinary USync lookups.
 * - Include retry keys on the first failed decrypt.
 * - Resolve the sender participant (not the group JID) when repairing a
 *   group-message session.
 *
 * This script intentionally fails closed if the installed package's code
 * shape differs. It never edits authentication credentials or Signal state.
 */
import fs from 'node:fs';
import path from 'node:path';

const packageRoot = path.join(process.cwd(), 'node_modules', '@whiskeysockets', 'baileys');
const patches = [
  {
    file: path.join(packageRoot, 'lib', 'Socket', 'messages-send.js'),
    edits: [
      {
        name: 'avoid forced LID session recreation on every USync lookup',
        pattern: /await assertSessions\\(lids,\\s*true\\);/g,
        replacement: 'await assertSessions(lids);'
      }
    ]
  },
  {
    file: path.join(packageRoot, 'lib', 'Socket', 'messages-recv.js'),
    edits: [
      {
        name: 'include session keys in the first decrypt retry',
        pattern: /sendRetryRequest\\(node,\\s*!encNode\\)/g,
        replacement: 'sendRetryRequest(node, true)'
      },
      {
        name: 'repair the group participant session rather than the group JID',
        pattern: /const fromJid = node\\.attrs\\.from;/g,
        replacement: 'const fromJid = node.attrs.participant || node.attrs.from;'
      }
    ]
  }
];

function applyEdit(source, edit, file) {
  const matches = source.match(edit.pattern) || [];
  if (matches.length === 0 && source.includes(edit.replacement)) {
    console.log('[Baileys compatibility] already applied: ' + edit.name);
    return source;
  }
  if (matches.length !== 1) {
    throw new Error(
      '[Baileys compatibility] Expected exactly one match for "' +
      edit.name + '" in ' + file + ', found ' + matches.length +
      '. Refusing to deploy with an unverified patch.'
    );
  }
  console.log('[Baileys compatibility] applied: ' + edit.name);
  return source.replace(edit.pattern, edit.replacement);
}

if (!fs.existsSync(packageRoot)) {
  throw new Error('[Baileys compatibility] Baileys package not found at ' + packageRoot);
}

for (const entry of patches) {
  if (!fs.existsSync(entry.file)) {
    throw new Error('[Baileys compatibility] Expected Baileys file not found: ' + entry.file);
  }
  let source = fs.readFileSync(entry.file, 'utf8');
  for (const edit of entry.edits) source = applyEdit(source, edit, path.relative(process.cwd(), entry.file));
  fs.writeFileSync(entry.file, source, 'utf8');
}

console.log('[Baileys compatibility] All guarded inbound-session patches are active.');
