# Running on Cloudflare (needs the paid plan)

**This is not the setup in use.** Cloudflare Containers require the Workers
Paid plan, so the live deployment runs on a free Oracle Cloud VM instead -
see [../DEPLOY.md](../DEPLOY.md). These notes are kept in case that changes.

The app runs as a **Cloudflare Container** with a small Worker in front. It has
to be a container rather than a plain Worker because it holds a Kafka consumer
open and keeps every running train in memory, and Workers only run per request.

The container **sleeps when nobody is looking at the map** and wakes on the next
request, so you only pay for the hours it is actually awake. A cold start takes
a few seconds, and the map then fills over a minute or two as the feed replays.

## What you need once

1. **A Workers Paid plan.** Containers are not on the free plan. It is $5 a
   month plus usage; see https://developers.cloudflare.com/containers/pricing/
2. **This repo on GitHub**, which it already is.

## First deploy

1. In the Cloudflare dashboard, go to **Workers & Pages > Create > Import a
   repository**, and pick this repo.
2. Leave the build command empty. Set the **deploy command** to:

       npx wrangler deploy

   Cloudflare builds the Dockerfile for you, so you do not need Docker.
3. Once it has deployed, add the marketplace credentials as **secrets** on the
   Worker (Settings > Variables and Secrets > Add, type Secret). They are the
   same values that are in your local `.env`:

       KAFKA_BROKERS
       KAFKA_TOPIC
       KAFKA_USERNAME
       KAFKA_PASSWORD
       KAFKA_GROUP_ID
       KAFKA_SASL_MECHANISM     (plain)
       KAFKA_FROM_BEGINNING     (true)

   Never commit these - that is why `.env` is in `.gitignore`.
4. Redeploy once after adding the secrets, then open the Worker's URL.

## After that

Every push to the default branch rebuilds and redeploys automatically.

## Things worth knowing

- **Run one copy.** The marketplace gives a single consumer group, so if this is
  running in the cloud you should not also run `start-live.cmd` at home - the
  two would split the trains between them.
- **Sizing.** The container asks for the `basic` instance (1 GiB). Measured peak
  memory with the whole network and a few thousand trains is about 680 MB, with
  the Node heap capped at 400 MB in the Dockerfile.
- **Cold starts.** The Worker waits up to 30 seconds for the container to answer
  on `/health`, then forwards the request. The map itself fills in afterwards.
- **Secrets live on the Worker**, and the Worker passes them into the container
  at startup. They are not baked into the image.
- **Where things are:** `worker/index.js` is the Worker, `Dockerfile` builds the
  container, `wrangler.jsonc` ties them together, and the app itself is
  unchanged - `server.js`, `src/`, `public/` and `data/`.

## Running it locally still works

`npm run demo` for simulated trains, or `start-live.cmd` on Windows for the live
feed. Nothing about the Cloudflare setup changes that.
