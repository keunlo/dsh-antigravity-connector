#!/usr/bin/env node
// A worker that dies while parsing its own config, before touching the model.
const args = process.argv.slice(2);
if (args.includes('--version')) {
  console.log('config-stub 1.0.0');
  process.exit(0);
}
process.stderr.write(
  'Error: failed to parse overlay C:\\Users\\x\\.dsh\\profiles\\headless\\cordis.patch.yml: ' +
    'YAMLParseError: Unexpected scalar at node end at line 1, column 4\n',
);
process.exit(1);
