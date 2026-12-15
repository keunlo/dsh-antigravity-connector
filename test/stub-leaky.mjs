#!/usr/bin/env node
/** Fake CLI that fails and leaks secrets on stderr, for redaction tests. */
const args = process.argv.slice(2);
if (args.includes('--version')) {
  console.log('leaky-stub 1.0.0');
  process.exit(0);
}
process.stderr.write('request failed: Authorization: Bearer abcdefghijklmnop123456\n');
process.stderr.write('provider key sk-proj-abcdefghijklmnopqrstuv was rejected\n');
process.stderr.write('google key AIzaSyD-abcdefghijklmnopqrstuvwxyz1234567890 rejected\n');
process.stderr.write('GEMINI_API_KEY=plain-text-secret-value\n');
process.exit(1);
