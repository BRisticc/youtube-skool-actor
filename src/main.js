/**
 * Skool YouTube Research Actor  v3.0
 * =====================================
 * Pretražuje YouTube, minuje komentare i opise videa za VOC.
 * 25 queries, 10 videa/query, 150 komentara/video.
 * Bolja scroll strategija — čeka network idle pre ekstrakcije.
 */

import { Actor, log } from 'apify';
import { PuppeteerCrawler, sleep } from 'crawlee';

await Actor.init();

const input = await Actor.getInput() ?? {};

const {
  searchQueries = [
    // Direktno branded
    'skool community platform review',
    'skool.com honest review',
    'skool vs kajabi which is better',
    'skool vs circle community platform',
    'skool vs mighty networks comparison',
    'skool alternative platforms 2024',
    // Use cases
    'how to grow skool community',
    'skool community engagement tips',
    'skool membership site setup',
    'skool games leaderboard explained',
    'skool affiliate program review',
    // Pain / problem searches
    'skool community not growing',
    'skool members not engaging',
    'skool platform problems',
    'online community platform problems',
    'membership site churn problem',
    // Influencer / authority
    'sam ovens skool platform',
    'alex hormozi skool community',
    'skool community success story',
    // Generic community platform (competitors mention Skool)
    'best online community platform 2024',
    'kajabi vs skool course platform',
    'circle so vs skool community',
    'online course community platform review',
    'how to build online community 2024',
    'community platform for course creators',
  ],
  maxVideosPerQuery    = 10,
  maxCommentsPerVideo  = 150,
  minCommentLength     = 30,
  proxyConfig          = { useApifyProxy: true, apifyProxyGroups: ['RESIDENTIAL'] },
} = input;

const proxyConfiguration = await Actor.createProxyConfiguration(proxyConfig);
const seenVideoIds = new Set();

const crawler = new PuppeteerCrawler({
  proxyConfiguration,
  maxConcurrency: 2,
  requestHandlerTimeoutSecs: 180,
  maxRequestRetries: 2,

  launchContext: {
    launchOptions: {
      headless: true,
      args: [
        '--no-sandbox', '--disable-setuid-sandbox',
        '--disable-dev-shm-usage', '--disable-gpu',
        '--window-size=1280,900', '--lang=en-US,en',
      ],
    },
  },

  async requestHandler({ page, request }) {
    const { type, query } = request.userData;

    // Block only images and fonts — keep XHR/fetch for lazy loading
    await page.setRequestInterception(true);
    page.on('request', req => {
      if (['image', 'font'].includes(req.resourceType())) req.abort();
      else req.continue();
    });
    await page.setExtraHTTPHeaders({ 'Accept-Language': 'en-US,en;q=0.9' });

    // ── SEARCH PAGE ───────────────────────────────────────────────────────────
    if (type === 'search') {
      log.info(`YouTube search: "${query}"`);

      try {
        await page.waitForSelector(
          'ytd-video-renderer a#video-title, ytd-rich-item-renderer a#video-title',
          { timeout: 30000 }
        );
      } catch {
        log.warning(`No results for: "${query}"`);
        return;
      }
      // Let JS render more results
      await sleep(2000);
      await page.evaluate(() => window.scrollBy(0, 2000));
      await sleep(1500);

      const videos = await page.evaluate((maxV) => {
        const els = document.querySelectorAll(
          'ytd-video-renderer a#video-title, ytd-rich-item-renderer a#video-title'
        );
        const results = [];
        els.forEach((el, i) => {
          if (i >= maxV) return;
          const href  = el.getAttribute('href') ?? '';
          const match = href.match(/[?&]v=([^&]+)/);
          if (!match) return;
          const card  = el.closest('ytd-video-renderer, ytd-rich-item-renderer');
          const chEl  = card?.querySelector('ytd-channel-name a, .ytd-channel-name yt-formatted-string');
          const metaEl = card?.querySelector('#video-info span, ytd-video-meta-block #metadata-line span');
          results.push({
            videoId:  match[1],
            title:    el.textContent.trim(),
            channel:  chEl?.textContent?.trim() ?? '',
            meta:     metaEl?.textContent?.trim() ?? '',
          });
        });
        return results;
      }, maxVideosPerQuery);

      log.info(`  ${videos.length} videos found`);

      for (const v of videos) {
        if (seenVideoIds.has(v.videoId)) continue;
        seenVideoIds.add(v.videoId);
        await Actor.addRequests([{
          url: `https://www.youtube.com/watch?v=${v.videoId}`,
          userData: { type: 'video', ...v, searchQuery: query },
        }]);
      }
    }

    // ── VIDEO PAGE (description + comments) ──────────────────────────────────
    else if (type === 'video') {
      const { videoId, title: videoTitle, channel, searchQuery, meta } = request.userData;
      log.info(`  Mining: "${videoTitle?.slice(0, 65)}"`);

      // Wait for video page to load
      try {
        await page.waitForSelector('h1.ytd-watch-metadata, #title h1, ytd-watch-metadata h1', { timeout: 30000 });
      } catch {
        log.warning(`  Video page failed: ${videoId}`);
        return;
      }

      // Get video description
      const description = await page.evaluate(() => {
        const el = document.querySelector(
          '#description-inline-expander .content, ytd-text-inline-expander .content, #description .content, #description yt-formatted-string'
        );
        return el?.innerText?.trim() ?? '';
      });

      // Scroll strategy: push past description to trigger comment lazy load
      await page.evaluate(() => window.scrollTo(0, 600));
      await sleep(1200);
      await page.evaluate(() => window.scrollTo(0, 1200));
      await sleep(1200);

      // Wait for comments to appear
      let commentsLoaded = false;
      for (let attempt = 0; attempt < 5; attempt++) {
        try {
          await page.waitForSelector('ytd-comment-thread-renderer', { timeout: 8000 });
          commentsLoaded = true;
          break;
        } catch {
          await page.evaluate(() => window.scrollBy(0, 800));
          await sleep(1000);
        }
      }

      if (!commentsLoaded) {
        log.warning(`  Comments not loaded: ${videoId}`);
        // Still save video description if it mentions Skool
        if (description && /skool/i.test(description)) {
          await Actor.pushData({
            source:       'YouTube',
            video_id:     videoId,
            video_title:  videoTitle,
            channel,
            meta,
            search_query: searchQuery,
            video_url:    `https://youtube.com/watch?v=${videoId}`,
            description:  description.slice(0, 3000),
            comment_text: '',
            comment_type: 'description_only',
            scraped_at:   new Date().toISOString(),
          });
        }
        return;
      }

      // Scroll down to load more comments
      const scrollRounds = Math.ceil(maxCommentsPerVideo / 20);
      for (let i = 0; i < scrollRounds; i++) {
        await page.evaluate(() => window.scrollBy(0, 1500));
        await sleep(800);
      }

      const comments = await page.evaluate((maxC, minLen) => {
        const threads = document.querySelectorAll('ytd-comment-thread-renderer');
        const results = [];
        threads.forEach((el, i) => {
          if (i >= maxC) return;
          const textEl   = el.querySelector('#content-text, ytd-expander #content-text');
          const likeEl   = el.querySelector('#vote-count-middle');
          const repEl    = el.querySelector('#replies-count, #more-replies');
          const authEl   = el.querySelector('#author-text span');
          const text     = textEl?.innerText?.trim() ?? '';
          if (text.length < minLen) return;
          results.push({
            text:        text.slice(0, 1200),
            like_count:  parseInt(likeEl?.innerText?.replace(/\D/g, '') ?? '0') || 0,
            reply_count: parseInt(repEl?.innerText?.replace(/\D/g, '') ?? '0') || 0,
            author:      authEl?.innerText?.trim() ?? 'Anonymous',
            is_question: text.includes('?'),
          });
        });
        return results;
      }, maxCommentsPerVideo, minCommentLength);

      log.info(`    ${comments.length} comments collected`);

      // Save each comment as separate record for easy analysis
      for (const comment of comments) {
        await Actor.pushData({
          source:       'YouTube',
          video_id:     videoId,
          video_title:  videoTitle,
          channel,
          meta,
          search_query: searchQuery,
          video_url:    `https://youtube.com/watch?v=${videoId}`,
          description:  description.slice(0, 1000),
          author:       comment.author,
          comment_text: comment.text,
          like_count:   comment.like_count,
          reply_count:  comment.reply_count,
          is_question:  comment.is_question,
          scraped_at:   new Date().toISOString(),
        });
      }

      // Also save video-level record with description
      if (description.length > 50) {
        await Actor.pushData({
          source:        'YouTube',
          video_id:      videoId,
          video_title:   videoTitle,
          channel,
          meta,
          search_query:  searchQuery,
          video_url:     `https://youtube.com/watch?v=${videoId}`,
          description:   description.slice(0, 3000),
          comment_text:  '',
          comment_type:  'video_description',
          scraped_at:    new Date().toISOString(),
        });
      }
    }
  },

  failedRequestHandler({ request, error }) {
    log.error(`FAILED: ${request.url} | ${error.message}`);
  },
});

const requests = searchQueries.map(query => ({
  url: `https://www.youtube.com/results?search_query=${encodeURIComponent(query)}&sp=CAISAhAB`,
  userData: { type: 'search', query },
}));

log.info(`Starting ${requests.length} YouTube searches...`);
await crawler.run(requests);

log.info('\nDone. Results in Apify Dataset.');
await Actor.exit();
