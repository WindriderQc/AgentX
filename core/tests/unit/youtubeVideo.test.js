'use strict';

const { resolveYoutubeVideo, resolveYoutubeVideos } = require('../../src/services/youtubeVideo');

const env = { SEARXNG_URL: 'http://search.example.test:8080/base/' };
const id = 'Ab_1-cD2Ef3';
const other = 'Qt89_6-XYZ0';
const watch = 'https://www.youtube.com/watch?v=' + id;
const response = results => ({ ok: true, json: async () => ({ results }) });

describe('Core YouTube video resolution', () => {
  const fetchImpl = jest.fn();
  const resolve = (input, options) => resolveYoutubeVideo(input, { env, fetchImpl, ...options });
  const list = (input, options) => resolveYoutubeVideos(input, { env, fetchImpl, ...options });

  beforeEach(() => fetchImpl.mockReset());
  afterEach(() => jest.restoreAllMocks());

  it.each([
    watch + '&list=ignored&t=48',
    'https://m.youtube.com/watch?v=' + id,
    'https://youtube.com/shorts/' + id,
    'https://www.youtube.com/live/' + id,
    'https://youtu.be/' + id + '?si=private',
    'https://www.youtube.com/embed/' + id,
    'https://www.youtube-nocookie.com/embed/' + id + '?autoplay=1'
  ])('keeps just a valid video ID from %s even offline', async link => {
    expect(await resolve(link, { env: {} })).toEqual({ id, title: 'YouTube' });
    expect(await list(link, { env: {} })).toEqual([{ id, title: 'YouTube' }]);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it.each([
    'https://youtube.com.example.test/watch?v=' + id,
    'https://user@youtube.com/watch?v=' + id,
    'https://youtube.com@evil.test/watch?v=' + id,
    'https://www.youtube.com:9999/embed/' + id,
    'http://youtu.be/' + id,
    'https://www.youtube.com/playlist?list=' + id,
    'https://youtube.com/watch?v=bad',
    watch + '&v=' + other,
    'https://www.youtube-nocookie.com/watch?v=' + id,
    '//youtu.be/' + id, 'youtu.be/' + id, 'javascript:alert(0)', '<iframe src="anything">',
    '!!redirect secret', 'topic https://private.test/story', 'x'.repeat(201), null, {}, ' '
  ])('does not forward a refused input (%p) to search', async input => {
    expect(await resolve(input)).toBeNull();
    expect(await list(input)).toEqual([]);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('ranks before trimming to five distinct choices, returning only IDs and plain titles', async () => {
    const rows = Array.from({ length: 6 }, (_, i) => ({
      url: 'https://youtu.be/Example_00' + i, title: 'Avion en papier ' + i
    }));
    fetchImpl.mockResolvedValueOnce(response([
      { url: 'https://unrelated.test/watch?v=' + id, title: 'Tutoriel avion en papier' },
      { url: watch, title: 'Des avions dans le ciel' },
      ...rows,
      { url: 'https://www.youtube.com/watch?v=Example_005&t=30', title: 'Avion en <b>papier</b> pas à pas', iframe_src: 'ignored' }
    ]));
    expect(await list('comment faire un avion en papier')).toEqual([
      { id: 'Example_005', title: 'Avion en papier pas à pas' },
      { id: 'Example_000', title: 'Avion en papier 0' },
      { id: 'Example_001', title: 'Avion en papier 1' },
      { id: 'Example_002', title: 'Avion en papier 2' },
      { id: 'Example_003', title: 'Avion en papier 3' }
    ]);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it.each([1, 2])('supplements %i distinct match(es) without reordering or relabelling them', async count => {
    const first = [{ id, title: 'Gâteau aux poires' }, { id: other, title: 'Gâteau aux pommes' }].slice(0, count);
    fetchImpl.mockResolvedValueOnce(response([
      ...first.map(video => ({ url: 'https://youtu.be/' + video.id, title: video.title })),
      { url: watch, title: 'Gâteau aux poires' }, { url: watch, title: 'Gâteau aux poires' }
    ])).mockResolvedValueOnce(response([
      { url: watch, title: 'Recette de gâteau pommes et poires' },
      { url: 'https://youtu.be/Example_000', title: 'Gâteau aux pommes' },
      { url: 'https://youtu.be/Example_001', title: 'Recette de gâteau pommes et poires' },
      { url: 'https://youtu.be/Example_002', title: 'Recette de tarte au citron' }
    ]));
    expect(await list('comment faire un gâteau pommes poires')).toEqual([
      ...first, { id: 'Example_001', title: 'Recette de gâteau pommes et poires' },
      { id: 'Example_000', title: 'Gâteau aux pommes' }
    ]);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    expect(new URL(fetchImpl.mock.calls[1][0]).searchParams.get('categories')).toBe('general');
  });

  it('skips a second request once three distinct videos are available', async () => {
    const choices = [id, other, 'Example_000'].map(id => ({ id, title: 'Avion' }));
    fetchImpl.mockResolvedValueOnce(response(choices.map(({ id, title }) => ({ url: 'https://youtu.be/' + id, title }))));
    expect(await list('avion')).toEqual(choices);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it('retains a partial list on fallback failure but discards it when the caller cancels', async () => {
    const first = response([{ url: watch, title: 'Avion' }]);
    fetchImpl.mockResolvedValueOnce(first).mockRejectedValueOnce(new Error('offline'));
    expect(await list('avion')).toEqual([{ id, title: 'Avion' }]);

    const controller = new AbortController();
    fetchImpl.mockResolvedValueOnce(first).mockImplementationOnce(async () => {
      controller.abort();
      return response([{ url: 'https://youtu.be/' + other, title: 'Avion' }]);
    });
    expect(await list('avion', { signal: controller.signal })).toEqual([]);
    expect(fetchImpl).toHaveBeenCalledTimes(4);
  });

  it('uses the configured provider only and chooses the closest title in provider order', async () => {
    fetchImpl.mockResolvedValueOnce(response([
      { url: 'https://unrelated.test/watch?v=' + id, title: 'Gâteaux poires et amandes' },
      { url: 'https://youtu.be/' + other, title: '- YouTube', content: 'Gâteaux poires et amandes' },
      { url: 'https://youtu.be/' + other, title: 'Comment faire un gâteau au citron' },
      { url: 'https://youtu.be/' + other, title: 'Gâteau aux poires' },
      { url: watch + '&tracking=ignored', title: 'Gâteau <b>poires</b> et amandes', iframe_src: 'https://unrelated.test/' },
      { url: 'https://youtu.be/' + other, title: 'Gâteau poires et amandes' }
    ]));
    const q = 'comment faire un gateau aux poires et amandes';
    expect(await resolve(q)).toEqual({ id, title: 'Gâteau poires et amandes' });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    const [request, options] = fetchImpl.mock.calls[0];
    const url = new URL(request);
    expect(url.origin + url.pathname).toBe(env.SEARXNG_URL + 'search');
    expect(Object.fromEntries(url.searchParams)).toEqual({ q, engines: 'youtube', language: 'fr', safesearch: '1', format: 'json' });
    expect(options).toMatchObject({ redirect: 'error', signal: expect.any(AbortSignal) });
  });

  it.each([
    ['comment faire un avion en papier', 'Courses d’avions en papier', 'Avion en papier, le tutoriel'],
    ['comment faire des crêpes sucrées', 'Les crêpes sucrées en fête', 'Recette de crêpes sucrées'],
    ['how to make a paper plane', 'Paper plane contest', 'Paper plane step by step']
  ])('prefers an instructional title for %s when topical matches tie', async (query, otherTitle, title) => {
    fetchImpl.mockResolvedValueOnce(response([{ url: 'https://youtu.be/' + other, title: otherTitle }, { url: watch, title }]));
    expect(await resolve(query)).toEqual({ id, title });
  });

  it('tries one targeted web search when no relevant YouTube result is available', async () => {
    fetchImpl.mockResolvedValueOnce(response([{ url: watch, title: 'Lemon cake' }]))
      .mockResolvedValueOnce(response([
        null, { url: 'http:///url?q=redirect', title: 'Kite tutorial' },
        { url: 'https://www.youtube.com/watch/?v=' + id, title: 'Kite tutorial' }
      ]));
    expect(await resolve('kite tutorial', { language: 'en-CA' })).toEqual({ id, title: 'Kite tutorial' });
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    const url = new URL(fetchImpl.mock.calls[1][0]);
    expect(url.origin + url.pathname).toBe(env.SEARXNG_URL + 'search');
    expect(Object.fromEntries(url.searchParams)).toMatchObject({ q: 'site:youtube.com kite tutorial', language: 'en', categories: 'general' });
    expect(url.searchParams.has('engines')).toBe(false);
  });

  it('limits the result window and rejects fabricated HTML, empty and malformed responses', async () => {
    const rows = Array(25).fill({ title: 'Bateau', iframe_src: watch });
    fetchImpl.mockResolvedValueOnce(response([...rows, { title: 'Bateau', url: watch }]))
      .mockResolvedValueOnce(response({ title: 'Bateau', url: watch }));
    expect(await resolve('bateau')).toBeNull();
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it('degrades to no card result on missing configuration or search outage', async () => {
    expect(await resolve('bateau', { env: {} })).toBeNull();
    expect(fetchImpl).not.toHaveBeenCalled();
    fetchImpl.mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce({ ok: false });
    expect(await resolve('bateau')).toBeNull();
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it('bounds each attempt and discards late results', async () => {
    const timer = new AbortController();
    const timeout = jest.spyOn(AbortSignal, 'timeout').mockReturnValue(timer.signal);
    fetchImpl.mockImplementation(async () => {
      timer.abort();
      return response([{ url: watch, title: 'Bateau' }]);
    });
    expect(await resolve('bateau')).toBeNull();
    expect(timeout).toHaveBeenCalledWith(4000);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it('propagates cancellation, including during JSON parsing, and never starts a fallback', async () => {
    const controller = new AbortController();
    const options = { signal: controller.signal };
    fetchImpl.mockResolvedValueOnce({ ok: true, json: async () => {
      controller.abort();
      return { results: [{ url: watch, title: 'Bateau' }] };
    } });
    expect(await resolve('bateau', options)).toBeNull();
    expect(fetchImpl.mock.calls[0][1].signal.aborted).toBe(true);
    expect(await resolve('bateau', options)).toBeNull();
    expect(await resolve(watch, options)).toBeNull();
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });
});
