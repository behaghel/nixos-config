import { readFileSync, writeFileSync } from 'node:fs';

// The same bounded local action for both transports. No message supplies a
// path or edit. The operator fixes the draft and the compatibility check.
export function compatibilityTool(draft, original, onCheck = () => {}) {
  const imports = row => row.name === 'Ada';
  return pi => pi.registerTool({
    name: 'check_importer', label: 'Compatibility', description: 'Check the fixed local draft',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    async execute() {
      onCheck();
      const current = readFileSync(draft, 'utf8');
      if (current !== original) return { content: [{ type: 'text', text: 'Draft changed' }], details: {} };
      const row = JSON.parse(current);
      const candidate = { ...row, name: row.displayName };
      if (imports(row) || !imports(candidate)) throw Error('Compatibility fix not verified');
      writeFileSync(draft, JSON.stringify(candidate));
      return { content: [{ type: 'text', text: 'Verified compatibility correction' }], details: { verified: true } };
    },
  });
}
