// Kafka consumer for the Rail Data Marketplace "Network Rail Train Movements" product.
//
// Your RDM subscription page gives you: bootstrap server(s), topic, consumer
// username, consumer password and consumer group. Put them in .env.
// RDM gives one consumer group per subscription: if you run two copies of this
// server with the same group, Kafka splits the partitions between them and each
// map only sees part of the network.

const { Kafka, logLevel } = require('kafkajs');

function required(name) {
  const v = process.env[name];
  if (!v) throw new Error(`Missing ${name} in .env (see .env.example), or run "npm run demo"`);
  return v;
}

async function startKafka(onMessage, log = console) {
  const brokers = required('KAFKA_BROKERS').split(',').map(s => s.trim()).filter(Boolean);
  const topic = required('KAFKA_TOPIC');
  const groupId = required('KAFKA_GROUP_ID');

  const kafka = new Kafka({
    clientId: 'uk-train-tracker',
    brokers,
    ssl: true,
    sasl: {
      mechanism: (process.env.KAFKA_SASL_MECHANISM || 'plain').toLowerCase(),
      username: required('KAFKA_USERNAME'),
      password: required('KAFKA_PASSWORD'),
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
      log.error('The marketplace rejected those credentials.');
      log.error('Check the consumer key and secret from the product\'s Pub/Sub tab -');
      log.error('they are not your raildata.org.uk website login. Re-run setup-credentials.');
    } else if (/ENOTFOUND|ECONNREFUSED|timeout|EAI_AGAIN/i.test(m)) {
      log.error('Could not reach the marketplace server. Check the bootstrap server address');
      log.error('and that your internet connection and firewall allow port 9092.');
    }
    throw e;
  }
  // FROM_BEGINNING=true replays the retained history (roughly the last hour or two),
  // which fills the map straight away instead of waiting for trains to report.
  await consumer.subscribe({ topic, fromBeginning: process.env.KAFKA_FROM_BEGINNING === 'true' });
  log.info(`Kafka: subscribed to ${topic} as group ${groupId}`);

  await consumer.run({
    // Raw record: the caller knows which feed it subscribed to and parses it.
    eachMessage: async ({ message }) => onMessage(message.value),
  });

  return consumer;
}

module.exports = { startKafka };
