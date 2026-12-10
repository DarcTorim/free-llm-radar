// Сквозная проверка разведки на подменённых ответах сайтов (без интернета).
// node test/discovery-e2e.js [DATA_DIR] — два прохода: второй показывает разницу «новые/пропавшие».
process.env.DATA_DIR = process.argv[2] || '/tmp/radar-disc';
const { rmSync } = await import('node:fs');
rmSync(process.env.DATA_DIR, { recursive: true, force: true });
const store = await import('../src/store.js'); await store.load();
const agent = await import('../src/agent.js');

const orModels = (n, extra = []) => ({ data: [
  ...Array.from({ length: n }, (_, i) => ({ id: `vendor${i % 7}/model-${i}:free`, name: `Model ${i}`, context_length: [8192, 32768, 131072, 262144][i % 4], pricing: { prompt: '0', completion: '0' } })),
  ...extra,
  ...Array.from({ length: 300 }, (_, i) => ({ id: `paid/model-${i}`, pricing: { prompt: '0.000001', completion: '0.000002' } })),
] });
const lists = {
  cheahjs: '## Free Providers\n### [Groq](https://console.groq.com)\nLimits: 14,400 requests/day\n### [Cerebras](https://cloud.cerebras.ai)\n### [Kilo Code](https://kilo.ai)\nBase URL https://api.kilo.ai/api/openrouter/v1\n## Providers with trial credits\n### [Nebius](https://studio.nebius.com)\n$1 credit\n',
  mnfst: '| Provider | Base URL |\n|---|---|\n| [Groq](https://groq.com) | https://api.groq.com/openai/v1 |\n| [Kilo Code](https://kilo.ai) | https://api.kilo.ai/api/openrouter/v1 |\n| [Ollama Cloud](https://ollama.com) | https://ollama.com/v1 |\n',
  freellm: '| Provider | Base URL | Key |\n|---|---|---|\n| LLM7.io | https://api.llm7.io/v1 | No |\n| OVHcloud AI Endpoints | https://oai.endpoints.kepler.ai.cloud.ovh.net/v1 | Registration |\n| ModelScope | https://api-inference.modelscope.cn/v1 | Registration |\n| [Scaleway](https://scaleway.com) | https://api.scaleway.ai/v1 | Card |\n',
  amardeep: '## Provider APIs\n### Google Gemini 🇺🇸\nhttps://generativelanguage.googleapis.com/v1beta\n### Zhipu AI\nhttps://open.bigmodel.cn/api/paas/v4/\n',
  cybird: null, // имитируем недоступный список
};
let pass = 1;
const realFetch = globalThis.fetch;
globalThis.fetch = async (url) => {
  const u = String(url);
  const json = (o) => new Response(JSON.stringify(o), { headers: { 'content-type': 'application/json' } });
  if (u.includes('openrouter.ai/api/v1/models')) return json(pass === 1 ? orModels(40) : orModels(43, []));
  if (u.includes('api.llm7.io/v1/models')) return json({ data: ['gpt-4o-mini', 'deepseek-v3-0324', 'qwen2.5-coder-32b', 'mistral-small-3.1-24b', 'deepseek-r1', 'codestral-latest'].map((id) => ({ id })) });
  if (u.includes('catalog.endpoints.ai.ovh.net')) return json([{ name: 'gpt-oss-120b', context_length: 131072 }, { name: 'gpt-oss-20b' }, { name: 'Qwen3-32B' }, { name: 'Mistral-Small-3.2-24B' }, { name: 'bge-m3' }]);
  if (u.includes('gen.pollinations.ai')) return new Response('unauthorized', { status: 401 });
  if (u.includes('router.huggingface.co')) return json({ data: Array.from({ length: 118 }, (_, i) => ({ id: `org/hf-model-${i}`, providers: [{ context_length: 32768 }] })) });
  const m = u.match(/raw\.githubusercontent\.com\/[^/]+\/[^/]+\/HEAD/);
  if (m) {
    const src = agent.LIST_SOURCES.find((s) => u.startsWith(s.url));
    const body = src && lists[src.id];
    return body == null ? new Response('nope', { status: 404 }) : new Response(body);
  }
  if (u.includes('api.github.com/search')) return json({ items: [{ full_name: 'someone/free-ai-list', html_url: 'https://github.com/someone/free-ai-list', stargazers_count: 812, description: 'Ещё один список бесплатных AI API', pushed_at: '2026-11-20' }] });
  throw new Error('offline: ' + u);
};

await agent.runDiscovery();
pass = 2;
await agent.runDiscovery();
const s = store.getState().scanStats;
let fails = 0; const check = (c, msg) => { console.log(c ? '✓' : '✗', msg); if (!c) fails++; };
const by = Object.fromEntries(s.sources.map((x) => [x.id, x]));
check(by.openrouter.count === 43 && by.openrouter.added.length === 3, `OpenRouter: ${by.openrouter.count} бесплатных, +${by.openrouter.added.length} с прошлого раза`);
check(by.llm7.count === 6, `LLM7: ${by.llm7.count} моделей без ключа`);
check(by.ovh.count === 4, `OVHcloud: ${by.ovh.count} моделей (эмбеддинг отфильтрован)`);
check(!by.pollinations.ok, 'Pollinations без ключа ответил 401 — отмечено как недоступно');
check(by.huggingface.kind === 'credits' && by.huggingface.count === 118, 'Hugging Face учтён отдельно — за кредиты');
check(by.cybird.ok === false, 'недоступный список не ломает сканирование');
const cands = store.getState().candidates.map((c) => c.name).sort();
check(cands.includes('Kilo Code') && cands.includes('Ollama Cloud') && cands.includes('Nebius') && cands.includes('Scaleway'), `новые провайдеры: ${cands.join(', ')}`);
check(!cands.includes('Groq') && !cands.includes('LLM7.io') && !cands.includes('Zhipu AI') && !cands.includes('Google Gemini'), 'известные (Groq, LLM7, Zhipu, Gemini) не попали в находки');
const kilo = store.getState().candidates.find((c) => c.name === 'Kilo Code');
check(kilo.lists.length === 2 && kilo.endpoint === 'https://api.kilo.ai/api/openrouter/v1', 'Kilo Code: упомянут в 2 списках, base URL взят из списка');
check(s.totals.freeModels === 43 + 6 + 4, `итого бесплатных моделей: ${s.totals.freeModels}`);
globalThis.fetch = realFetch;
console.log(fails ? `Провалено: ${fails}` : 'Всё прошло');
await new Promise((r) => setTimeout(r, 700)); // дать store записать state.json
process.exit(fails ? 1 : 0);
