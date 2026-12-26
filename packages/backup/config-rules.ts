// SPDX-License-Identifier: Apache-2.0
// Structural validation rules for a backup Worker's Wrangler config so backup
// and scratch bindings can never alias live data or expose public routes.
// Zero node:* imports.

const WORKFLOW_NAME_PATTERN = /^[a-z0-9][a-z0-9-]*-backup$/;

export interface BucketBindingShape {
  readonly binding?: string | undefined;
  readonly bucket_name?: string | undefined;
}

export interface DatabaseBindingShape {
  readonly binding?: string | undefined;
  readonly database_name?: string | undefined;
  readonly database_id?: string | undefined;
}

export interface WranglerShape {
  readonly name?: string | undefined;
  readonly workers_dev?: boolean | undefined;
  readonly preview_urls?: boolean | undefined;
  readonly route?: unknown;
  readonly routes?: readonly unknown[] | undefined;
  readonly triggers?: { readonly crons?: readonly unknown[] | undefined } | undefined;
  readonly r2_buckets?: readonly BucketBindingShape[] | undefined;
  readonly d1_databases?: readonly DatabaseBindingShape[] | undefined;
  readonly workflows?: readonly { readonly name?: string | undefined; readonly class_name?: string | undefined }[] | undefined;
  readonly observability?:
    | {
        readonly traces?: { readonly enabled?: boolean | undefined } | undefined;
        readonly logs?: { readonly invocation_logs?: boolean | undefined } | undefined;
      }
    | undefined;
}

export interface BackupConfigRuleOptions {
  readonly sourceBuckets: readonly string[];
  readonly backupBucketBinding?: string | undefined;
  readonly scratchBucketBinding?: string | undefined;
  readonly dbBinding?: string | undefined;
  readonly scratchDbBinding?: string | undefined;
  readonly workflowClass: string;
  readonly defaultWorkflowName?: string | undefined;
}

/**
 * Checks a backup Worker config against the primary Worker config.
 * Returns human-readable binding problems (never bucket names, database IDs, or hostnames).
 */
export function backupConfigProblems(
  backup: WranglerShape,
  primary: WranglerShape,
  options: BackupConfigRuleOptions,
): string[] {
  const problems: string[] = [];
  const backupBinding = options.backupBucketBinding ?? "BACKUP";
  const scratchBinding = options.scratchBucketBinding ?? "SCRATCH";
  const dbBinding = options.dbBinding ?? "DB";
  const scratchDbBinding = options.scratchDbBinding ?? "SCRATCH_DB";
  const ownBuckets = [backupBinding, scratchBinding];

  const buckets = new Map((backup.r2_buckets ?? []).map((b) => [b.binding, b.bucket_name]));
  const databases = new Map((backup.d1_databases ?? []).map((d) => [d.binding, d]));
  const primaryBuckets = new Map((primary.r2_buckets ?? []).map((b) => [b.binding, b.bucket_name]));
  const primaryDb = (primary.d1_databases ?? []).find((d) => d.binding === dbBinding);

  for (const name of [...options.sourceBuckets, ...ownBuckets]) {
    if (!buckets.get(name)) problems.push(`no ${name} bucket`);
  }
  for (const name of [dbBinding, scratchDbBinding]) {
    if (!databases.get(name)?.database_id) problems.push(`no ${name} database`);
  }
  for (const name of options.sourceBuckets) {
    if (buckets.get(name) && buckets.get(name) !== primaryBuckets.get(name)) {
      problems.push(`${name} is not the primary Worker's ${name} bucket`);
    }
  }
  if (!primaryDb || databases.get(dbBinding)?.database_id !== primaryDb.database_id) {
    problems.push(`${dbBinding} is not the primary Worker's database`);
  }

  const primaryNames = new Set(
    [...primaryBuckets.values(), ...options.sourceBuckets.map((name) => buckets.get(name))].filter(Boolean),
  );
  for (const name of ownBuckets) {
    if (primaryNames.has(buckets.get(name))) {
      problems.push(`${name} is one of the primary Worker's buckets`);
    }
  }
  if (buckets.get(backupBinding) && buckets.get(backupBinding) === buckets.get(scratchBinding)) {
    problems.push(`${backupBinding} and ${scratchBinding} are the same bucket`);
  }
  const db = databases.get(dbBinding);
  const scratchDb = databases.get(scratchDbBinding);
  if (
    db &&
    scratchDb &&
    (db.database_id === scratchDb.database_id ||
      (Boolean(db.database_name) && db.database_name === scratchDb.database_name))
  ) {
    problems.push(`${scratchDbBinding} is the primary Worker's database`);
  }

  if (backup.workers_dev !== false || backup.preview_urls !== false) {
    problems.push("workers.dev and preview URLs must be off");
  }
  if (backup.route !== undefined || (backup.routes ?? []).length > 0) {
    problems.push("the backup Worker takes no route");
  }
  if ((backup.triggers?.crons ?? []).length > 0) {
    problems.push("a schedule goes on the Workflow (workflows[].schedules), not on a cron trigger");
  }
  const flow = (backup.workflows ?? []).find((w) => w.class_name === options.workflowClass);
  const expectedName = backup.name ?? options.defaultWorkflowName;
  if (!flow || !flow.name || !WORKFLOW_NAME_PATTERN.test(flow.name) || (expectedName && flow.name !== expectedName)) {
    problems.push(`no <prefix>-backup Workflow matching the Worker name running ${options.workflowClass}`);
  }
  if (backup.observability?.traces?.enabled !== false) {
    problems.push("traces stay off: spans can record R2 keys");
  }
  if (backup.observability?.logs?.invocation_logs !== false) {
    problems.push("invocation logs stay off");
  }
  return problems;
}

export function workflowName(
  backup: WranglerShape,
  workflowClass: string,
  defaultName?: string,
): string | undefined {
  return (backup.workflows ?? []).find((w) => w.class_name === workflowClass)?.name ?? defaultName;
}

export function bucketName(config: WranglerShape, binding: string): string | undefined {
  return (config.r2_buckets ?? []).find((b) => b.binding === binding)?.bucket_name;
}
