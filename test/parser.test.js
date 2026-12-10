import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseReadme } from '../src/agent.js';

const md = `# Free LLM resources
## Free Providers
### [OpenRouter](https://openrouter.ai)
**Limits:** 20 requests/minute
- Llama 3.3 70B Instruct
- Qwen 3 32B
### [Brand New AI](https://console.brandnew.ai)
Limits: 1000 requests/day
Base URL: \`https://api.brandnew.ai/v1\`
- Brand Model 7B
## Providers with trial credits
### [Trial Corp](https://trial.example.com)
$5 credits when you sign up
`;

test('README: ### заголовки, модели, раздел, base URL из текста', () => {
  const items = parseReadme(md);
  assert.equal(items.length, 3);
  assert.deepEqual(items[0].models, ['Llama 3.3 70B Instruct', 'Qwen 3 32B']);
  assert.equal(items[1].name, 'Brand New AI');
  assert.equal(items[1].endpoint, 'https://api.brandnew.ai/v1');
  assert.match(items[2].section, /trial/i);
});

const table = `## Quick Reference
| Provider | Base URL | Get Key | Card? |
|---|---|---|---|
| [LLM7.io](https://llm7.io) | https://api.llm7.io/v1 | [Get Key →](https://token.llm7.io) | No |
| Google Gemini 🇺🇸 | https://generativelanguage.googleapis.com/v1beta | [Get Key →](https://aistudio.google.com) | No |
| [Zeta Cloud](https://zeta.example) | https://api.zeta.example/openai/v1 | — | No |
| 1 | junk | | |
`;

test('README: строки таблиц с base URL, без заголовка и мусора', () => {
  const items = parseReadme(table);
  const names = items.map((i) => i.name);
  assert.deepEqual(names, ['LLM7.io', 'Google Gemini', 'Zeta Cloud']);
  assert.equal(items[2].endpoint, 'https://api.zeta.example/openai/v1');
  assert.equal(items[1].endpoint, 'https://generativelanguage.googleapis.com/v1beta');
});
