// Чтение и запись базы в репозиторий GitHub. Все три файла меняются одним коммитом.
import { csvToJournal, journalToCsv, itemsToCsv, summaryMarkdown, mergeOps, commitMessage, localIso } from './core.js';

const API = 'https://api.github.com';
const DIR = 'sklad';

class ApiError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

function explain(status, headers) {
  if (status === 401) return 'Токен неверный или истёк срок его действия';
  if (status === 403 || status === 429) {
    return headers.get('x-ratelimit-remaining') === '0' || headers.has('retry-after')
      ? 'GitHub временно ограничил запросы, повторите позже'
      : 'У токена нет права записи (нужно Contents: Read and write)';
  }
  if (status === 404) return 'Репозиторий не найден или токен не имеет к нему доступа';
  return `GitHub ответил ошибкой ${status}`;
}

export function createClient({ repo, token }) {
  const base = `${API}/repos/${repo}`;

  async function request(path, { method = 'GET', body, raw } = {}) {
    let res;
    try {
      res = await fetch(base + path, {
        method,
        cache: 'no-store',
        signal: AbortSignal.timeout(30000),
        headers: {
          Authorization: `Bearer ${token}`,
          Accept: raw ? 'application/vnd.github.raw+json' : 'application/vnd.github+json',
        },
        body: body && JSON.stringify(body),
      });
    } catch {
      throw new ApiError(0, 'Нет связи с GitHub');
    }
    if (!res.ok) throw new ApiError(res.status, explain(res.status, res.headers));
    return raw ? res.text() : res.json();
  }

  const info = () => request('');

  async function head(branch) {
    try {
      return (await request(`/git/ref/heads/${encodeURIComponent(branch)}`)).object.sha;
    } catch (e) {
      if (e.status === 409 || e.status === 404) return null; // в репозитории ещё нет коммитов
      throw e;
    }
  }

  // Ищем файл по дереву коммита: так «файла нет» нельзя спутать со случайной ошибкой 404,
  // из-за которой база была бы перезаписана.
  async function readJournal(treeSha) {
    const dir = (await request(`/git/trees/${treeSha}`)).tree.find((f) => f.path === DIR && f.type === 'tree');
    if (!dir) return [];
    const file = (await request(`/git/trees/${dir.sha}`)).tree.find((f) => f.path === 'operations.csv');
    if (!file) return [];
    return csvToJournal(await request(`/git/blobs/${file.sha}`, { raw: true }));
  }

  /** Отправляет очередь и возвращает свежий журнал. */
  async function sync(queue) {
    const branch = (await info()).default_branch;
    for (let attempt = 0; ; attempt++) {
      let sha = await head(branch);
      if (!sha) {
        if (!queue.length) return { journal: [], rejected: [] };
        // Git Data API не работает с пустым репозиторием, поэтому нужен первый коммит.
        await request(`/contents/${DIR}/README.md`, {
          method: 'PUT',
          body: { message: 'Создание базы склада', content: btoa('# Sklad\n') },
        });
        sha = await head(branch);
        if (!sha) throw new ApiError(0, 'Не удалось создать базу в репозитории');
      }
      const commit = await request(`/git/commits/${sha}`);
      const { journal, items, added, rejected } = mergeOps(await readJournal(commit.tree.sha), queue);
      if (!added.length) return { journal, rejected };

      const file = (name, content) => ({ path: `${DIR}/${name}`, mode: '100644', type: 'blob', content });
      const tree = await request('/git/trees', {
        method: 'POST',
        body: {
          base_tree: commit.tree.sha,
          tree: [
            file('operations.csv', journalToCsv(journal)),
            file('items.csv', itemsToCsv(items)),
            file('README.md', summaryMarkdown(items, localIso())),
          ],
        },
      });
      const next = await request('/git/commits', {
        method: 'POST',
        body: { message: commitMessage(added), tree: tree.sha, parents: [sha] },
      });
      try {
        await request(`/git/refs/heads/${encodeURIComponent(branch)}`, { method: 'PATCH', body: { sha: next.sha, force: false } });
        return { journal, rejected };
      } catch (e) {
        // Другой телефон успел записать раньше: перечитываем базу и повторяем.
        if (![409, 422].includes(e.status) || attempt >= 5) throw e;
        await new Promise((r) => setTimeout(r, 300 * (attempt + 1) + Math.random() * 500));
      }
    }
  }

  return { info, sync };
}
