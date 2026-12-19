import { NodeSDK } from '@opentelemetry/sdk-node';
import { OTLPTraceExporter } from '@opentelemetry/exporter-trace-otlp-http';
import { OTLPMetricExporter } from '@opentelemetry/exporter-metrics-otlp-http';
import { OTLPLogExporter } from '@opentelemetry/exporter-logs-otlp-http';
import { PeriodicExportingMetricReader } from '@opentelemetry/sdk-metrics';
import {
  BatchLogRecordProcessor,
  LoggerProvider,
  type LogRecordExporter,
  type LogRecordProcessor,
  type SdkLogRecord,
} from '@opentelemetry/sdk-logs';
import { SeverityNumber } from '@opentelemetry/api-logs';
import {
  detectResources,
  envDetector,
  hostDetector,
  processDetector,
  resourceFromAttributes,
} from '@opentelemetry/resources';
import { setLogSink, type LogLevel, type LogSink } from '../logger';

let sdk: NodeSDK | null = null;
let loggerProvider: LoggerProvider | null = null;

export interface TelemetryOptions {
  serviceName: string;
  serviceVersion: string;
  otlpEndpoint?: string;
  /**
   * Where log records go when log export is on; tests pass an in-memory exporter. It never turns
   * export on by itself: `OTEL_LOGS_EXPORTER=otlp` and an endpoint still decide.
   */
  logExporter?: LogRecordExporter;
}

/**
 * Logs leave the machine only when asked for twice: an OTLP endpoint (`OTEL_EXPORTER_OTLP_ENDPOINT`
 * only; `OTEL_EXPORTER_OTLP_LOGS_ENDPOINT` is not read), and `otlp` in the comma-separated
 * `OTEL_LOGS_EXPORTER`. An endpoint alone exports traces and metrics, as before.
 * `OTEL_SDK_DISABLED=true` stops the SDK's traces and metrics, so it stops our log provider too.
 */
export function logExportEnabled(endpoint: string | undefined, env = process.env): boolean {
  const exporters = (env.OTEL_LOGS_EXPORTER ?? '').split(',').map((v) => v.trim().toLowerCase());
  const disabled = (env.OTEL_SDK_DISABLED ?? '').trim().toLowerCase() === 'true';
  return !!endpoint && exporters.includes('otlp') && !disabled;
}

// Constitution 13: the queue is bounded; when the collector is slow or gone, records past it are
// dropped, never held.
export const LOG_BATCH = {
  maxQueueSize: 2048,
  maxExportBatchSize: 512,
  scheduledDelayMillis: 1_000,
  // Short: the Hub's shutdown waits on the last export before it exits.
  exportTimeoutMillis: 3_000,
} as const;

/** A record's body is cut to this many bytes, so one huge line cannot fill a batch. */
export const LOG_BODY_MAX_BYTES = 8 * 1024;

const DROP_WARN_INTERVAL_MS = 60_000;

const SEVERITY: Record<LogLevel, SeverityNumber> = {
  debug: SeverityNumber.DEBUG,
  info: SeverityNumber.INFO,
  warn: SeverityNumber.WARN,
  error: SeverityNumber.ERROR,
};

/**
 * The console path's redaction has already run. On top of it, nothing of a URL's query string
 * leaves the machine (signed artifact URLs and stream tokens carry their secret there):
 *  - from a `?` whose query has a `=`, everything up to the next whitespace;
 *  - any other `?k=v` or `&k=v` pair, wherever it is;
 *  - the same percent-encoded (`%3F` or `%26`, then `%3D`), as in a nested URL.
 */
export function stripQueryStrings(text: string): string {
  return (
    text
      // Each try stops at the next `%3F` or `%26`, so a long line stays linear.
      .replace(/(%3F|%26)(?:(?!%3F|%26|%3D)\S)*%3D\S*/gi, '$1[REDACTED]')
      .replace(/\?[^\s?]*=\S*/g, '?[REDACTED]')
      .replace(/([?&])[^=\s&?]+=[^&\s]*/g, '$1[REDACTED]')
  );
}

function truncateBody(text: string): string {
  const bytes = Buffer.from(text, 'utf8');
  if (bytes.length <= LOG_BODY_MAX_BYTES) return text;
  return `${bytes.subarray(0, LOG_BODY_MAX_BYTES).toString('utf8')}…[truncated]`;
}

/**
 * Counts what the batch processor drops when its queue is full and says so on the console at most
 * once a minute, and at shutdown. The warning goes to the console directly, never through the
 * logger, so it is never exported. The queue length read is the processor's own
 * (`_finishedLogRecords` in sdk-logs 0.223.3, pinned); a test checks the count.
 */
class DropCountingProcessor implements LogRecordProcessor {
  private dropped = 0;
  private lastWarnAt = 0;

  constructor(
    private readonly inner: BatchLogRecordProcessor,
    private readonly maxQueueSize: number,
  ) {}

  onEmit(record: SdkLogRecord): void {
    const queued = (this.inner as any)._finishedLogRecords?.length;
    if (typeof queued === 'number' && queued >= this.maxQueueSize) {
      this.dropped++;
      this.warn(false);
    }
    this.inner.onEmit(record);
  }

  forceFlush(): Promise<void> {
    return this.inner.forceFlush();
  }

  async shutdown(): Promise<void> {
    try {
      await this.inner.shutdown();
    } finally {
      this.warn(true);
    }
  }

  private warn(final: boolean): void {
    if (this.dropped === 0) return;
    const now = Date.now();
    if (!final && now - this.lastWarnAt < DROP_WARN_INTERVAL_MS) return;
    console.warn(
      `[${new Date(now).toISOString()}] [WARN] [Telemetry] OTLP log export queue full: ` +
        `${this.dropped} record(s) dropped`,
    );
    this.dropped = 0;
    this.lastWarnAt = now;
  }
}

function otlpLogSink(provider: LoggerProvider): LogSink {
  return (level, scope, text) => {
    // `emit` takes the active context, so a line logged inside a span carries its trace and span id.
    provider.getLogger(scope).emit({
      severityNumber: SEVERITY[level],
      severityText: level.toUpperCase(),
      body: truncateBody(stripQueryStrings(text)),
    });
  };
}

export function initTelemetry(opts: TelemetryOptions): void {
  if (sdk) return;

  const endpoint = opts.otlpEndpoint ?? process.env.OTEL_EXPORTER_OTLP_ENDPOINT;
  if (!endpoint) {
    return;
  }

  // One resource for traces, metrics and logs: the SDK's usual detectors (OTEL_SERVICE_NAME and
  // OTEL_RESOURCE_ATTRIBUTES, process, host) over our own service name and version.
  const resource = resourceFromAttributes({
    'service.name': opts.serviceName,
    'service.version': opts.serviceVersion,
  }).merge(detectResources({ detectors: [envDetector, processDetector, hostDetector] }));

  sdk = new NodeSDK({
    resource,
    autoDetectResources: false,
    traceExporter: new OTLPTraceExporter({ url: `${endpoint}/v1/traces` }),
    metricReaders: [
      new PeriodicExportingMetricReader({
        exporter: new OTLPMetricExporter({ url: `${endpoint}/v1/metrics` }),
        exportIntervalMillis: 15_000,
      }),
    ],
    // No processors: the SDK would otherwise build a global logger provider from OTEL_LOGS_EXPORTER
    // (otlp when unset) and OTEL_EXPORTER_OTLP_LOGS_ENDPOINT, exporting what libraries log through
    // the logs API without our redaction. With none, that provider drops every record.
    logRecordProcessors: [],
  });

  sdk.start();

  if (logExportEnabled(endpoint)) {
    // Our own provider, not the SDK's global one: only the Hub's logger, after redaction, can
    // write to it, never a library emitting through the logs API.
    const exporter = opts.logExporter ?? new OTLPLogExporter({ url: `${endpoint}/v1/logs` });
    loggerProvider = new LoggerProvider({
      resource,
      processors: [
        new DropCountingProcessor(
          new BatchLogRecordProcessor({ exporter, ...LOG_BATCH }),
          LOG_BATCH.maxQueueSize,
        ),
      ],
    });
    setLogSink(otlpLogSink(loggerProvider));
  }
}

/** Whether this process is exporting its logs (only after `initTelemetry`, never from env alone). */
export function logExportActive(): boolean {
  return loggerProvider !== null;
}

/**
 * Both providers shut down side by side. A collector that is down or slow never makes this reject:
 * the records still queued are lost, as the bounded queue would drop them anyway.
 */
export async function shutdownTelemetry(): Promise<void> {
  setLogSink(null);
  const provider = loggerProvider;
  const running = sdk;
  loggerProvider = null;
  sdk = null;
  await Promise.allSettled([provider?.shutdown(), running?.shutdown()]);
}
