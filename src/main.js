/**
 * Skool YouTube Research Actor  v2.0
 * =====================================
 * Traži Skool videe na YouTubeu, pa minuje comment sekcije za VOC.
 * Sve queries i keywords editabilne iz Input taba. NEMA AI.
 */

import { Actor, log } from 'apify';
import { PuppeteerCrawler, sleep } from 'crawlee';
import { scoreComment, categorize, extractVocQuotes } from './scorer.js';

await Actor.init();

const input = await Actor.getInput() ?? {};
const {
  searchQueries       = ['skool community tutorial 2024'],
  extraSearchQueries  = [],
  painKeywords        = ["can't", 'not working', 'manually', 'ghost town', 'churn'],
  maxVideosPerQuery   = 4,
  maxCommentsPerVideo = 60,
  minPainScore        = 18,
  onlySaveQuestions   = false,
  proxyConfig         = { useApifyProxy: true, apifyProxyGroups: ['RESIDENTIAL'] },
} = input;

const allQueries = [...new Set([...searchQueries, ...extraSearchQueries])];

log.info('=== Skool YouTube Research Actor v2.0 ===');
log.info(`Queries: ${allQueries.length} | Pain keywords: ${painKeywords.length}`);

const proxyConfiguration = await Actor.createProxyConfiguration(proxyConfig);
const seenVideoIds = new Set();

const crawler = new PuppeteerCrawler({
  proxyConfiguration,
  maxConcurrency:            1,
  requestHandlerTimeoutSecs: 120,
  maxRequestRetries:         2,
  launchContext: {
    launchOptions: {
      headless: true,
      args: ['--no-sandbox', '--disable-setuid-sandbox', '--disable-dev-shm-usage', '--disable-gpu', '--window-size=1280,900', '--lang=en-US,en'],
    },
  },

  async requestHandler({ page, request }) {
    const { type, query } = request.userData;

    await page.setRequestInterception(true);
    page.on('request', req => {
      if (['image', 'font', 'media', 'stylesheet'].includes(req.resourceType())) req.abort();
      else req.continue();
    });
    await page.setExtraHTTPHeaders({ 'Accept-Language': 'en-US,en;q=0.9' });

    // ── SEARCH STRANICA ───────────────────────────────────────────────────────
    if (type === 'search') {
      log.info(`YouTube search: "${query}"`);

      try {
        await page.waitForSelector('ytd-video-renderer a#video-title, ytd-rich-item-renderer a#video-title', { timeout: 25000 });
      } catch {
        log.warning(`Nema rezultata za: "${query}"`);
        return;
      }
      await sleep(1500);

      const videos = await page.evaluate((maxV) => {
        const els = document.querySelectorAll('ytd-video-renderer a#video-title, ytd-rich-item-renderer a#video-title');
        const results = [];
        els.forEach((el, i) => {
          if (i >= maxV) return;
          const href  = el.getAttribute('href') ?? '';
          const match = href.match(/[?&]v=([^&]+)/);
          if (!match) return;
          const card  = el.closest('ytd-video-renderer, ytd-rich-item-renderer');
          const chEl  = card?.querySelector('ytd-channel-name a, .ytd-channel-name yt-formatted-string');
          results.push({
            videoId: match[1],
            title:   el.textContent.trim(),
            channel: chEl?.textContent?.trim() ?? '',
          });
        });
        return results;
      }, maxVideosPerQuery);

      log.info(`  ${videos.length} videa pronađeno`);

      for (const v of videos) {
        if (seenVideoIds.has(v.videoId)) continue;
        seenVideoIds.add(v.videoId);
        await Actor.addRequests([{
          url: `https://www.youtube.com/watch?v=${v.videoId}`,
          userData: { type: 'comments', ...v, searchQuery: query },
        }]);
      }
    }

    // ── COMMENTS STRANICA ─────────────────────────────────────────────────────
    else if (type === 'comments') {
      const { videoId, title: videoTitle, channel, searchQuery } = request.userData;
      log.info(`  Mining: "${videoTitle?.slice(0, 65)}"`);

      try {
        await page.waitForSelector('h1.ytd-watch-metadata, #title h1', { timeout: 25000 });
      } catch {
        log.warning(`  Video page nije učitan: ${videoId}`);
        return;
      }

      // Scroll da triggeruje lazy-load komentara
      for (let i = 0; i < 7; i++) {
        await page.evaluate(() => window.scrollBy(0, 750));
        await sleep(900);
      }

      try {
        await page.waitForSelector('ytd-comment-thread-renderer', { timeout: 25000 });
      } catch {
        log.warning(`  Komentari se nisu učitali: ${videoId}`);
        return;
      }

      // Još malo scroll-a za više komentara
      for (let i = 0; i < 4; i++) {
        await page.evaluate(() => window.scrollBy(0, 1000));
        await sleep(700);
      }

      const rawComments = await page.evaluate((maxC) => {
        const threads = document.querySelectorAll('ytd-comment-thread-renderer');
        const results = [];
        threads.forEach((el, i) => {
          if (i >= maxC) return;
          const textEl  = el.querySelector('#content-text');
          const likeEl  = el.querySelector('#vote-count-middle');
          const repEl   = el.querySelector('#replies-count');
          const authEl  = el.querySelector('#author-text span');
          const text    = textEl?.innerText?.trim() ?? '';
          if (text.length < 25) return;
          results.push({
            text:       text.slice(0, 900),
            likeCount:  parseInt(likeEl?.innerText?.replace(/\D/g, '') ?? '0') || 0,
            replyCount: parseInt(repEl?.innerText?.replace(/\D/g, '') ?? '0') || 0,
            author:     authEl?.innerText?.trim() ?? 'Anonymous',
          });
        });
        return results;
      }, maxCommentsPerVideo);

      log.info(`    ${rawComments.length} sirovih komentara`);

      let saved = 0;
      for (const comment of rawComments) {
        const scoring = scoreComment(comment.text, painKeywords);
        if (scoring.painScore < minPainScore) continue;
        if (onlySaveQuestions && !scoring.isQuestion) continue;

        await Actor.pushData({
          source:           'YouTube',
          video_id:         videoId,
          video_title:      videoTitle,
          channel,
          search_query:     searchQuery,
          video_url:        `https://youtube.com/watch?v=${videoId}`,
          author:           comment.author,
          comment_text:     comment.text,
          like_count:       comment.likeCount,
          reply_count:      comment.replyCount,
          is_question:      scoring.isQuestion,
          problem_category: categorize(comment.text),
          voc_quotes:       extractVocQuotes(comment.text, painKeywords),
          pain_score:       scoring.painScore,
          signal:           scoring.signal,
          matched_words:    scoring.matchedWords,
          matched_patterns: scoring.amplifiers,
          scraped_at:       new Date().toISOString(),
        });
        saved++;
      }
      log.info(`    ✓ Sačuvano ${saved} pain komentara`);
    }
  },

  failedRequestHandler({ request, error }) {
    log.error(`FAILED: ${request.url} | ${error.message}`);
  },
});

const requests = allQueries.map(query => ({
  url: `https://www.youtube.com/results?search_query=${encodeURIComponent(query)}&sp=CAISAhAB`,
  userData: { type: 'search', query },
}));

log.info(`Queuing ${requests.length} YouTube pretraga...`);
await crawler.run(requests);

log.info('\n✅ YouTube mining završen.');
log.info('💡 Dodaj queries: Input → searchQueries ili extraSearchQueries');

await Actor.exit();
