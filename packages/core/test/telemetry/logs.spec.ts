import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { expect } from 'chai';
import { trace } from '@opentelemetry/api';
import { SeverityNumber, logs } from '@opentelemetry/api-logs';
import { InMemoryLogRecordExporter, type ReadableLogRecord } from '@opentelemetry/sdk-logs';
import { createLogger } from '../../src/logger';
import {
  initTelemetry,
  LOG_BATCH,
  LOG_BODY_MAX_BYTES,
  logExportActive,
  shutdownTelemetry,
  stripQueryStrings,
} from '../../src/telemetry';

// The stock in-memory exporter forgets its records on shutdown; keep them for the assertions.
class KeepingExporter extends InMemoryLogRecordExporter {
  shutdown(): Promise<void> {
    return Promise.resolve();
  }
}

// Nothing listens here: traces and metrics fail fast and quietly, logs go to the test's exporter.
const DEAD_ENDPOINT = 'http://127.0.0.1:1';

describe('OTLP log export', () => {
  const saved = {
    logs: process.env.OTEL_LOGS_EXPORTER,
    disabled: process.env.OTEL_SDK_DISABLED,
    endpoint: process.env.OTEL_EXPORTER_OTLP_ENDPOINT,
    service: process.env.OTEL_SERVICE_NAME,
    attributes: process.env.OTEL_RESOURCE_ATTRIBUTES,
  };
  let exporter: KeepingExporter;

  beforeEach(() => {
    exporter = new KeepingExporter();
    delete process.env.OTEL_LOGS_EXPORTER;
    delete process.env.OTEL_EXPORTER_OTLP_ENDPOINT;
    delete process.env.OTEL_SDK_DISABLED;
    delete process.env.OTEL_SERVICE_NAME;
    delete process.env.OTEL_RESOURCE_ATTRIBUTES;
  });

  afterEach(async () => {
    await shutdownTelemetry();
    for (const [key, value] of [
      ['OTEL_LOGS_EXPORTER', saved.logs],
      ['OTEL_EXPORTER_OTLP_ENDPOINT', saved.endpoint],
      ['OTEL_SDK_DISABLED', saved.disabled],
      ['OTEL_SERVICE_NAME', saved.service],
      ['OTEL_RESOURCE_ATTRIBUTES', saved.attributes],
    ] as const) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  const start = (endpoint?: string) =>
    initTelemetry({
      serviceName: 'test',
      serviceVersion: '0.0.0',
      otlpEndpoint: endpoint,
      logExporter: exporter,
    });

  // Shutdown flushes the batch processor into the exporter.
  const exported = async (): Promise<ReadableLogRecord[]> => {
    await shutdownTelemetry();
    return exporter.getFinishedLogRecords();
  };

  it('exports the redacted text with its severity and logger scope', async () => {
    process.env.OTEL_LOGS_EXPORTER = 'otlp';
    start(DEAD_ENDPOINT);
    expect(logExportActive()).to.equal(true);

    createLogger('DeviceRegistry').warn(
      'login {"password":"hunter2"}',
      'Authorization: Bearer abc123',
    );

    const [record, ...rest] = await exported();
    expect(rest).to.have.length(0);
    expect(record.body).to.equal(
      'login {"password":"[REDACTED]"} Authorization: Bearer [REDACTED]',
    );
    expect(record.severityNumber).to.equal(SeverityNumber.WARN);
    expect(record.severityText).to.equal('WARN');
    expect(record.instrumentationScope.name).to.equal('DeviceRegistry');
  });

  it('never exports a query string, absolute or relative', async () => {
    process.env.OTEL_LOGS_EXPORTER = 'otlp';
    start(DEAD_ENDPOINT);

    const log = createLogger('Artifacts');
    log.info('put https://s3.example/b/k?X-Amz-Signature=deadbeef&X-Amz-Credential=abc done');
    log.error('upgrade /xenon/api/v1/devices/u1/screen?token=xst1.secret refused');

    const bodies = (await exported()).map((r) => String(r.body));
    expect(bodies).to.deep.equal([
      'put https://s3.example/b/k?[REDACTED] done',
      'upgrade /xenon/api/v1/devices/u1/screen?[REDACTED] refused',
    ]);
    expect(bodies.join(' ')).not.to.match(/deadbeef|xst1\.secret|X-Amz/);
  });

  it('attaches the active span context to a line logged inside a span', async () => {
    process.env.OTEL_LOGS_EXPORTER = 'otlp';
    start(DEAD_ENDPOINT);

    const log = createLogger('Automation');
    let traceId = '';
    let spanId = '';
    trace.getTracer('test').startActiveSpan('work', (span) => {
      traceId = span.spanContext().traceId;
      spanId = span.spanContext().spanId;
      log.info('inside');
      span.end();
    });
    log.info('outside');

    const [inside, outside] = await exported();
    expect(inside.spanContext?.traceId).to.equal(traceId).and.not.match(/^0+$/);
    expect(inside.spanContext?.spanId).to.equal(spanId);
    expect(outside.spanContext).to.equal(undefined);
  });

  it('exports nothing with an endpoint but no OTEL_LOGS_EXPORTER', async () => {
    start(DEAD_ENDPOINT);
    expect(logExportActive()).to.equal(false);
    createLogger('Hub').info('hello');
    expect(await exported()).to.have.length(0);
  });

  it('sends nothing a library logs through the global logs API to the collector', async () => {
    // The SDK would build its own global log exporter from the environment (otlp when
    // OTEL_LOGS_EXPORTER is unset, at OTEL_EXPORTER_OTLP_LOGS_ENDPOINT), unredacted.
    const paths: string[] = [];
    const collector = http.createServer((req, res) => {
      paths.push(req.url ?? '');
      req.resume();
      req.on('end', () => res.end());
    });
    await new Promise<void>((resolve) => collector.listen(0, '127.0.0.1', resolve));
    const url = `http://127.0.0.1:${(collector.address() as AddressInfo).port}`;
    const savedLogsEndpoint = process.env.OTEL_EXPORTER_OTLP_LOGS_ENDPOINT;
    process.env.OTEL_EXPORTER_OTLP_LOGS_ENDPOINT = `${url}/v1/logs`;
    try {
      start(url);
      logs.getLogger('some-library').emit({ body: 'password=hunter2' });
      await shutdownTelemetry();
      expect(paths.filter((p) => p.startsWith('/v1/logs'))).to.deep.equal([]);
    } finally {
      if (savedLogsEndpoint === undefined) delete process.env.OTEL_EXPORTER_OTLP_LOGS_ENDPOINT;
      else process.env.OTEL_EXPORTER_OTLP_LOGS_ENDPOINT = savedLogsEndpoint;
      await new Promise((resolve) => collector.close(resolve));
    }
  });

  it('exports nothing with OTEL_LOGS_EXPORTER=otlp but no endpoint', async () => {
    process.env.OTEL_LOGS_EXPORTER = 'otlp';
    start(undefined);
    expect(logExportActive()).to.equal(false);
    createLogger('Hub').info('hello');
    expect(await exported()).to.have.length(0);
  });

  it('exports nothing for another OTEL_LOGS_EXPORTER value', async () => {
    process.env.OTEL_LOGS_EXPORTER = 'console';
    start(DEAD_ENDPOINT);
    expect(logExportActive()).to.equal(false);
    createLogger('Hub').info('hello');
    expect(await exported()).to.have.length(0);
  });

  it('exports nothing when OTEL_SDK_DISABLED=true', async () => {
    process.env.OTEL_LOGS_EXPORTER = 'otlp';
    process.env.OTEL_SDK_DISABLED = 'true';
    start(DEAD_ENDPOINT);
    expect(logExportActive()).to.equal(false);
    createLogger('Hub').info('hello');
    expect(await exported()).to.have.length(0);
  });

  it('shuts down even when the collector never answers', async () => {
    process.env.OTEL_LOGS_EXPORTER = 'otlp';
    const hanging = new KeepingExporter();
    hanging.export = () => undefined; // never calls back: the export times out
    initTelemetry({
      serviceName: 'test',
      serviceVersion: '0.0.0',
      otlpEndpoint: DEAD_ENDPOINT,
      logExporter: hanging,
    });
    createLogger('Hub').info('Shutting down Hub...');
    await shutdownTelemetry();
    expect(logExportActive()).to.equal(false);
  }).timeout(10_000);

  it('shuts down when an export fails', async () => {
    process.env.OTEL_LOGS_EXPORTER = 'otlp';
    const failing = new KeepingExporter();
    failing.export = (_records, done) => done({ code: 1, error: new Error('collector down') });
    initTelemetry({
      serviceName: 'test',
      serviceVersion: '0.0.0',
      otlpEndpoint: DEAD_ENDPOINT,
      logExporter: failing,
    });
    createLogger('Hub').info('Shutting down Hub...');
    await shutdownTelemetry();
    expect(logExportActive()).to.equal(false);
  });

  it('starts nothing from the environment alone, as on the admin path', () => {
    // `xenon-hub admin` never calls initTelemetry: env set, logger used, nothing exports.
    process.env.OTEL_LOGS_EXPORTER = 'otlp';
    process.env.OTEL_EXPORTER_OTLP_ENDPOINT = DEAD_ENDPOINT;
    createLogger('Admin').info('created key');
    expect(logExportActive()).to.equal(false);
  });

  it('stops exporting after shutdown', async () => {
    process.env.OTEL_LOGS_EXPORTER = 'otlp';
    start(DEAD_ENDPOINT);
    await shutdownTelemetry();
    expect(logExportActive()).to.equal(false);
    createLogger('Hub').info('after');
    expect(exporter.getFinishedLogRecords()).to.have.length(0);
  });

  it('exports with OTEL_LOGS_EXPORTER as a list that names otlp', async () => {
    process.env.OTEL_LOGS_EXPORTER = 'console, OTLP';
    start(DEAD_ENDPOINT);
    expect(logExportActive()).to.equal(true);
    createLogger('Hub').info('hello');
    expect(await exported()).to.have.length(1);
  });

  it('gives log records the same detected resource as traces', async () => {
    process.env.OTEL_LOGS_EXPORTER = 'otlp';
    process.env.OTEL_SERVICE_NAME = 'xenon-hub-lab';
    process.env.OTEL_RESOURCE_ATTRIBUTES = 'deployment.environment=lab-1';
    start(DEAD_ENDPOINT);
    createLogger('Hub').info('hello');

    const [record] = await exported();
    const attrs = record.resource.attributes;
    expect(attrs['service.name']).to.equal('xenon-hub-lab');
    expect(attrs['deployment.environment']).to.equal('lab-1');
    expect(attrs['service.version']).to.equal('0.0.0');
    expect(attrs['host.name']).to.be.a('string');
  });

  it('cuts a body to 8 KiB', async () => {
    process.env.OTEL_LOGS_EXPORTER = 'otlp';
    start(DEAD_ENDPOINT);
    const quiet = console.info;
    console.info = () => undefined;
    try {
      createLogger('Hub').info('a'.repeat(LOG_BODY_MAX_BYTES * 2));
    } finally {
      console.info = quiet;
    }

    const [record] = await exported();
    const body = String(record.body);
    expect(body).to.equal(`${'a'.repeat(LOG_BODY_MAX_BYTES)}…[truncated]`);
  });

  it('drops past a full queue, counts the drops and warns on the console only', async () => {
    process.env.OTEL_LOGS_EXPORTER = 'otlp';
    start(DEAD_ENDPOINT);
    const warnings: string[] = [];
    const saved = { info: console.info, warn: console.warn };
    console.info = () => undefined;
    console.warn = (line: string) => void warnings.push(line);
    try {
      const log = createLogger('Flood');
      // Synchronously: the first full batch leaves at once and its export holds the next ones
      // back, so the queue then fills and the rest are dropped.
      const sent = LOG_BATCH.maxQueueSize + LOG_BATCH.maxExportBatchSize;
      for (let i = 0; i < sent + 52; i++) log.info(`line ${i}`);
      await shutdownTelemetry();
    } finally {
      Object.assign(console, saved);
    }

    const records = exporter.getFinishedLogRecords();
    expect(records).to.have.length(LOG_BATCH.maxQueueSize + LOG_BATCH.maxExportBatchSize);
    const counted = warnings
      .map((w) => /queue full: (\d+) record/.exec(w))
      .reduce((sum, m) => sum + (m ? Number(m[1]) : 0), 0);
    expect(counted).to.equal(52);
    expect(records.some((r) => String(r.body).includes('queue full'))).to.equal(false);
  });

  it('strips only query strings that carry a value', () => {
    expect(stripQueryStrings('is it ready? yes')).to.equal('is it ready? yes');
    expect(stripQueryStrings('a & b = c')).to.equal('a & b = c');
    expect(stripQueryStrings('GET /a?b=c&d=e 200')).to.equal('GET /a?[REDACTED] 200');
  });

  it('strips a whole query string, quotes and all', () => {
    expect(stripQueryStrings("GET /a?name=O'Brien&sig=abc 200")).to.equal('GET /a?[REDACTED] 200');
    expect(stripQueryStrings('{"u":"https://s3/x?a=1","b":"<c>?d=2&sig=e>"}')).not.to.match(
      /sig=e|a=1|d=2/,
    );
  });

  it('strips key=value pairs after an & with no ? before them', () => {
    expect(stripQueryStrings('cut url&sig=abc&token=def end')).to.equal(
      'cut url&[REDACTED]&[REDACTED] end',
    );
  });

  it('strips percent-encoded query strings in nested URLs', () => {
    const out = stripQueryStrings(
      'redirect /login?next%3Dhttps%3A%2F%2Fh%2Fs%3Ftoken%3Dxyz%26sig%3Dabc done',
    );
    expect(out).not.to.match(/xyz|abc/);
    expect(out.endsWith(' done')).to.equal(true);
    expect(stripQueryStrings('next %2Fa%3Fsig%3Dabc')).not.to.include('abc');
  });

  it('strips long pathological lines in linear time', () => {
    const started = Date.now();
    for (const shape of ['%3F', '%26a', '?a', '&a', 'a=', '?=']) {
      stripQueryStrings(shape.repeat(Math.floor((64 * 1024) / shape.length)));
    }
    expect(Date.now() - started).to.be.below(1_000);
  });

  it('exports lab credential shapes redacted', async () => {
    process.env.OTEL_LOGS_EXPORTER = 'otlp';
    start(DEAD_ENDPOINT);
    const quiet = console.info;
    console.info = () => undefined;
    try {
      const log = createLogger('Auth');
      log.info('key xk_abcdefghij123456 enroll xne_abcdefghij123456');
      log.info('remote http://h/wd/hub with xwd1.payload.signature');
      log.info('watch https://lab/xenon/#/watch/xst1.payload.signature');
      log.info('{"leaseToken":"lt-secret-lease"}');
      log.info('db postgres://admin:pass-word-1@db:5432/x');
      log.info('x-xenon-access-key: sh4r3t0k3n');
      log.info('Authorization: rawtoken123');
    } finally {
      console.info = quiet;
    }

    const bodies = (await exported()).map((r) => String(r.body)).join('\n');
    for (const secret of [
      'xk_abcdefghij123456',
      'xne_abcdefghij123456',
      'xwd1.payload',
      'xst1.payload',
      'lt-secret-lease',
      'pass-word-1',
      'sh4r3t0k3n',
      'rawtoken123',
    ]) {
      expect(bodies).not.to.include(secret);
    }
  });
});
