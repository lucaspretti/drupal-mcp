// Stands for `drush --uri=... mcp:editor`: answers from the request it reads on stdin.
let input = '';
process.stdin.on('data', (chunk) => { input += chunk; });
process.stdin.on('end', () => {
  const request = JSON.parse(input);
  if (request.args.title === 'refuse') {
    console.log(JSON.stringify({ ok: false, error: 'The content is not valid.', fields: { field_summary: 'required' } }));
  } else if (request.args.title === 'crash') {
    console.error('PHP Fatal error: boom');
    process.exit(1);
  } else {
    console.log(JSON.stringify({ ok: true, data: { argv: process.argv.slice(2), request } }));
  }
});
