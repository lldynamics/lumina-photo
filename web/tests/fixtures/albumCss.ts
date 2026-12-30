import assert from 'node:assert/strict';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { compile } from '@tailwindcss/node';
import postcss from 'postcss';
import { JSDOM } from 'jsdom';

// jsdom does not evaluate responsive media queries. Compile the rendered elements'
// utilities with the real stylesheet, and check which breakpoint owns each inset.
export async function albumStyles() {
  const url = new URL('../../src/index.css', import.meta.url);
  const compiler = await compile(fs.readFileSync(url, 'utf8'), {
    base: fileURLToPath(new URL('.', url)),
    onDependency() {},
  });
  const base = postcss.parse(compiler.build([]));
  const controls = new JSDOM('<input><textarea></textarea><select></select>');
  try {
    const covered = new Set<string>();
    base.walkAtRules('media', (media) => {
      if (media.params !== '(hover: none) and (pointer: coarse)') return;
      media.walkRules((rule) => {
        rule.walkDecls('font-size', (decl) => {
          if (decl.value !== 'max(16px, 1em)') return;
          for (const el of controls.window.document.querySelectorAll(rule.selector))
            covered.add(el.localName);
        });
      });
    });
    assert.deepEqual(covered, new Set(['input', 'textarea', 'select']));
  } finally {
    controls.window.close();
  }
  return function styles(el: Element, property: string) {
    const root = postcss.parse(compiler.build([...el.classList]));
    const values: [string, string][] = [];
    root.walkDecls(property, (decl) => {
      const rule = decl.parent;
      if (
        rule?.type !== 'rule' ||
        !rule.selector.startsWith('.') ||
        !el.classList.contains(rule.selector.slice(1).replaceAll('\\', ''))
      )
        return;
      const parent = rule.parent;
      const media = parent?.type === 'atrule' && parent.name === 'media' ? parent.params : '';
      values.push([media, decl.value]);
    });
    return values;
  };
}
