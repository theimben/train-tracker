// Kafka consumers for the Rail Data Marketplace feeds.
//
// Your RDM subscription page gives you, per product: bootstrap server(s),
// topic, consumer username, consumer password and consumer group.
//
// Two products can run at once - Darwin for passenger forecasts, Network Rail
// Train Movements for everything that actually moves, freight included - so
// each feed's settings carry a prefix: DARWIN_KAFKA_* and TRUST_KAFKA_*.
// Unprefixed KAFKA_* is still read as a fallback, which is what a single-feed
// setup already has.
//
// RDM gives one consumer group per subscription: run two copies of this
// server with the same group and Kafka splits the partitions between them,
// so each map only sees part of the network.

const { Kafka, logLevel } = require('kafkajs');

// A feed's own settings first, then the plain unprefixed ones.
//
// The marketplace issues one consumer key per account and uses it for every
// product, so the username and password are shared and are happy to fall
// back. The topic and the consumer group are per subscription, and borrowing
// the other feed's would be wrong rather than merely unauthenticated, so
// those two never fall back - a missing one is reported by name.
const OWN = new Set(['TOPIC', 'GROUP_ID']);
function setting(prefix, name) {
  if (prefix && OWN.has(name)) return process.env[`${prefix}KAFKA_${name}`] ?? '';
  return process.env[`${prefix}KAFKA_${name}`] ?? process.env[`KAFKA_${name}`] ?? '';
}

function required(prefix, name) {
  const v = setting(prefix, name);
  if (!v) throw new Error(`Missing ${prefix}KAFKA_${name} (see .env.example)`);
  return v;
}

// Which feeds are configured. A feed counts as configured when it has a topic
// of its own, or when it is the only feed and the unprefixed settings are set.
function configuredFeeds() {
  const out = [];
  if (process.env.DARWIN_KAFKA_TOPIC) out.push('darwin');
  if (process.env.TRUST_KAFKA_TOPIC) out.push('trust');
  return out;
}

async function startKafka(onMessage, log = console, prefix = '', label = 'feed') {
  const brokers = required(prefix, 'BROKERS').split(',').map(s => s.trim()).filter(Boolean);
  const topic = required(prefix, 'TOPIC');
  const groupId = required(prefix, 'GROUP_ID');

  const kafka = new Kafka({
    clientId: `uk-train-tracker-${label}`,
    brokers,
    ssl: true,
    sasl: {
      mechanism: (setting(prefix, 'SASL_MECHANISM') || 'plain').toLowerCase(),
      username: required(prefix, 'USERNAME'),
      password: required(prefix, 'PASSWORD'),
    },
    connectionTimeout: 30000,
    retry: { retries: 3 },
    // Silenced: kafkajs prints walls of raw JSON. Friendly messages below instead.
    logLevel: logLevel.NOTHING,
  });

  const consumer = kafka.consumer({ groupId });
  try {
    await consumer.connect();
  } catch (e) {
    const m = String(e.message || e);
    if (/SASL|Authentication|authenticat/i.test(m)) {
      log.error(`${label}: the marketplace rejected those credentials.`);
      log.error('Check the consumer key and secret from the product\'s Pub/Sub tab -');
      log.error('they are not your raildata.org.uk website login.');
    } else if (/ENOTFOUND|ECONNREFUSED|timeout|EAI_AGAIN/i.test(m)) {
      log.error(`${label}: could not reach the marketplace server. Check the bootstrap`);
      log.error('server address, and that your firewall allows port 9092.');
    }
    throw e;
  }
  // FROM_BEGINNING=true replays the retained history (roughly the last hour or two),
  // which fills the map straight away instead of waiting for trains to report.
  const fromBeginning = setting(prefix, 'FROM_BEGINNING') === 'true';
  await consumer.subscribe({ topic, fromBeginning });
  log.info(`${label}: subscribed to ${topic} as group ${groupId}`);

  await consumer.run({
    // Raw record: the caller knows which feed it subscribed to and parses it.
    eachMessage: async ({ message }) => onMessage(message.value),
  });

  return consumer;
}

module.exports = { startKafka, configuredFeeds, setting };
