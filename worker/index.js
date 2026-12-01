// Cloudflare Worker in front of the train tracker container.
//
// The app can't run as a plain Worker: it holds a Kafka consumer open and
// keeps every running train in memory. So it runs in a container, and this
// Worker starts it on the first request and forwards everything to it,
// WebSocket upgrades included.
//
// The container sleeps when nobody is looking at the map, and wakes on the
// next request. An open WebSocket keeps the Durable Object active, so the
// idle clock only starts once the last viewer has gone.

import { DurableObject } from 'cloudflare:workers';

const CONTAINER_PORT = 3000;
const IDLE_MS = 15 * 60 * 1000;   // sleep this long after the last viewer leaves
const READY_TRIES = 150;          // 150 x 200ms = up to 30s for a cold start
const READY_GAP_MS = 200;

// Settings handed to the container. Secrets are set on the Worker, never
// committed - see DEPLOY.md.
const PASS_THROUGH = [
  'KAFKA_BROKERS', 'KAFKA_TOPIC', 'KAFKA_USERNAME', 'KAFKA_PASSWORD',
  'KAFKA_GROUP_ID', 'KAFKA_SASL_MECHANISM', 'KAFKA_FROM_BEGINNING', 'FEED',
];

export class TrainTracker extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.starting = null;
    // An instance sets its own timeout, so re-apply it if the container is
    // already up when this object wakes.
    ctx.blockConcurrencyWhile(async () => {
      if (ctx.container?.running) await ctx.container.setInactivityTimeout(IDLE_MS);
    });
  }

  async fetch(request) {
    try {
      if (!this.starting) {
        this.starting = this.startAndWaitForPort()
          .finally(() => { this.starting = null; });
      }
      await this.starting;
    } catch (e) {
      return new Response(`The train tracker could not start: ${e.message}`, { status: 503 });
    }

    // Point the request at the container, keeping the path and query.
    const url = new URL(request.url);
    url.protocol = 'http:';
    url.host = 'container';
    const forwarded = new Request(url, request);
    forwarded.headers.delete('host');
    // Returned directly so a WebSocket upgrade survives.
    return this.ctx.container.getTcpPort(CONTAINER_PORT).fetch(forwarded);
  }

  async startAndWaitForPort() {
    const container = this.ctx.container;
    if (!container) throw new Error('no container is configured for this Worker');

    if (!container.running) {
      const env = {};
      for (const key of PASS_THROUGH) {
        if (this.env[key] != null && this.env[key] !== '') env[key] = String(this.env[key]);
      }
      if (!env.KAFKA_BROKERS) {
        throw new Error('the marketplace credentials are not set on this Worker');
      }
      container.start({
        image: container.images.base,
        instance: 'basic',      // 1 GiB; the track network and a few thousand trains need it
        enableInternet: true,   // required: the Kafka broker is on port 9092
        env,
      });
      await container.setInactivityTimeout(IDLE_MS);
    }

    const port = container.getTcpPort(CONTAINER_PORT);
    for (let i = 0; i < READY_TRIES; i++) {
      try {
        const res = await port.fetch('http://container/health', { signal: AbortSignal.timeout(1000) });
        if (res.ok) return;
      } catch {
        // not listening yet
      }
      await scheduler.wait(READY_GAP_MS);
    }
    throw new Error('it started but never answered on port ' + CONTAINER_PORT);
  }
}

export default {
  async fetch(request, env) {
    // One instance serves everyone: the feed gives a single consumer group,
    // so a second copy would split the trains between them.
    return env.TRACKER.getByName('main').fetch(request);
  },
};
