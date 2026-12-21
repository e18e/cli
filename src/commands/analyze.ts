import {type CommandContext} from 'gunshi';
import {promises as fsp, type Stats} from 'node:fs';
import * as prompts from '@clack/prompts';
import {styleText} from 'node:util';
import {meta} from './analyze.meta.js';
import {report} from '../index.js';
import {enableDebug} from '../logger.js';
import {wrapAnsi} from 'fast-wrap-ansi';
import {parseCategories} from '../categories.js';
import {LocalFileSystem} from '../local-file-system.js';
import {
  detectLockfile,
  getPackageJson,
  supportedLockfiles
} from '../utils/package-json.js';
import type {Message} from '../types.js';

function formatBytes(bytes: number) {
  const units = ['B', 'KB', 'MB', 'GB'];
  let size = bytes;
  let unitIndex = 0;

  while (size >= 1024 && unitIndex < units.length - 1) {
    size /= 1024;
    unitIndex++;
  }

  return `${size.toFixed(1)} ${units[unitIndex]}`;
}

const SEVERITY_RANK: Record<string, number> = {
  error: 3,
  warning: 2,
  suggestion: 1
};
const FAIL_THRESHOLD_RANK: Record<string, number> = {
  error: 3,
  warn: 2,
  info: 1,
  debug: 0
};

/** Unknown severities are treated like warnings so they are not silently dropped. */
function messageSeverityRank(m: Message): number {
  return SEVERITY_RANK[m.severity] ?? 2;
}

function messagesAtOrAboveSeverityThreshold(
  messages: Message[],
  thresholdRank: number
): Message[] {
  return messages.filter((m) => messageSeverityRank(m) >= thresholdRank);
}

async function validateProjectRoot(root: string): Promise<string | undefined> {
  if (!(await getPackageJson(new LocalFileSystem(root)))) {
    return `No valid package.json found in ${root}. Please run this command in a project directory.`;
  }
  if (!detectLockfile(root)) {
    return `No lockfile found in ${root}. Supported lockfiles: ${supportedLockfiles.join(', ')}.`;
  }
  return undefined;
}

export async function run(ctx: CommandContext<typeof meta>) {
  // Gunshi passes subcommand name as first positional; path is optional second
  const providedPath =
    ctx.positionals.length > 1 ? ctx.positionals[1] : undefined;
  const logLevel = ctx.values['log-level'];
  const quiet = ctx.values['quiet'];
  const reportLevel = ctx.values['report-level'];
  const jsonOutput = ctx.values['json'];
  let root: string | undefined;

  // Enable debug output based on log level
  if (logLevel === 'debug') {
    enableDebug('e18e:*');
  }

  if (!jsonOutput) {
    prompts.intro('Analyzing...');
  }

  let parsedCategories: ReturnType<typeof parseCategories>;
  try {
    parsedCategories = parseCategories(ctx.values.categories ?? 'all');
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    const descriptiveMessage = `Invalid --categories: ${message}`;
    if (jsonOutput) {
      process.stderr.write(`Error: ${descriptiveMessage}\n`);
    } else {
      prompts.cancel(descriptiveMessage);
    }
    process.exitCode = 1;
    return;
  }

  // Path can be a directory (analyze project)
  if (providedPath) {
    let stat: Stats | null;
    try {
      stat = await fsp.stat(providedPath);
    } catch {
      stat = null;
    }

    if (!stat || !stat.isDirectory()) {
      if (jsonOutput) {
        process.stderr.write(`Path must be a directory: ${providedPath}\n`);
      } else {
        prompts.cancel(`Path must be a directory: ${providedPath}`);
      }
      process.exitCode = 1;
      return;
    }

    root = providedPath;
  }

  const rootValidationError = await validateProjectRoot(root ?? process.cwd());
  if (rootValidationError) {
    if (jsonOutput) {
      process.stderr.write(`Error: ${rootValidationError}\n`);
    } else {
      prompts.cancel(`Error: ${rootValidationError}`);
    }
    process.exitCode = 1;
    return;
  }

  const customManifests = ctx.values['manifest'];
  const srcDirs = ctx.values['src'];

  const {stats, messages} = await report({
    root,
    manifest: customManifests,
    src: srcDirs,
    categories: parsedCategories
  });

  const thresholdRank = FAIL_THRESHOLD_RANK[logLevel] ?? 0;
  const effectiveReportLevel = quiet
    ? 'error'
    : reportLevel === 'auto'
      ? logLevel
      : reportLevel;
  const reportThresholdRank = FAIL_THRESHOLD_RANK[effectiveReportLevel] ?? 0;
  const visibleMessages = messagesAtOrAboveSeverityThreshold(
    messages,
    reportThresholdRank
  );
  const hasFailingMessages =
    thresholdRank > 0 &&
    messages.some((m) => messageSeverityRank(m) >= thresholdRank);

  if (jsonOutput) {
    process.stdout.write(
      JSON.stringify({stats, messages: visibleMessages}, null, 2) + '\n'
    );
    if (hasFailingMessages) {
      process.exitCode = 1;
    }
    return;
  }

  prompts.log.info('Summary');

  const totalDeps =
    stats.dependencyCount.production + stats.dependencyCount.development;
  const summaryPairs: Array<[string, string]> = [
    ['Package Name', stats.name],
    ['Version', stats.version],
    [
      'Install Size',
      stats.installSize === undefined
        ? 'Unknown'
        : formatBytes(stats.installSize)
    ],
    [
      'Dependencies',
      `${totalDeps} (${stats.dependencyCount.production} production, ${stats.dependencyCount.development} development)`
    ]
  ];

  // Iterate again (unfortunately) to display the stats
  if (stats.extraStats) {
    for (const stat of stats.extraStats) {
      const statName = stat.label ?? stat.name;
      const statValueString = stat.value.toString();
      summaryPairs.push([statName, statValueString]);
    }
  }

  let longestStatName = 0;

  // Iterate once to find the longest stat name
  for (const [label] of summaryPairs) {
    if (label.length > longestStatName) {
      longestStatName = label.length;
    }
  }

  for (const [label, value] of summaryPairs) {
    const paddingSize = longestStatName - label.length + value.length + 2;
    prompts.log.message(
      `${styleText('cyan', `${label}`)}${value.padStart(paddingSize)}`,
      {
        spacing: 0
      }
    );
  }

  prompts.log.info('Results:');
  prompts.log.message('', {spacing: 0});

  // Display tool analysis results (severity-filtered by --quiet / --report-level)
  if (messages.length > 0 && visibleMessages.length === 0) {
    const dimHint = quiet
      ? `${messages.length} issue(s) hidden by --quiet (errors only in output). Omit --quiet or lower --report-level to see them.`
      : reportLevel === 'auto'
        ? `${messages.length} issue(s) below --report-level ${effectiveReportLevel} (--report-level auto, same as --log-level); set --report-level to a lower value to see them.`
        : `${messages.length} issue(s) below --report-level ${effectiveReportLevel}; set --report-level to a lower value to see them.`;
    prompts.log.message(styleText('dim', dimHint), {spacing: 0});
  } else if (visibleMessages.length > 0) {
    const width = process.stdout?.columns ?? 80;
    const maxContentWidth = Math.max(20, width - 4);

    const labels = {
      error: {text: 'error', color: 'red'},
      warning: {text: 'warning', color: 'yellow'},
      suggestion: {text: 'suggestion', color: 'blue'}
    } as const;

    const labelWidth = Math.max(
      ...Object.values(labels).map((l) => l.text.length)
    );
    // Two leading spaces, then the severity column, then two spaces before text.
    const gutter = 2 + labelWidth + 2;

    const formatBulletMessage = (
      text: string,
      label: (typeof labels)[keyof typeof labels],
      location = ''
    ) => {
      const severity = styleText(label.color, label.text.padEnd(labelWidth));
      const locationCol = location ? `${styleText('dim', location)}  ` : '';
      const prefix = `  ${locationCol}${severity}  `;
      const indent = ' '.repeat(gutter + (location ? location.length + 2 : 0));
      return wrapAnsi(text, maxContentWidth)
        .split('\n')
        .map((line, i) => (i === 0 ? `${prefix}${line}` : `${indent}${line}`))
        .join('\n');
    };

    const errorMessages = visibleMessages.filter((m) => m.severity === 'error');
    const warningMessages = visibleMessages.filter(
      (m) => m.severity === 'warning'
    );
    const suggestionMessages = visibleMessages.filter(
      (m) => m.severity === 'suggestion'
    );

    const groups = new Map<string | undefined, Message[]>();
    for (const msg of visibleMessages) {
      const existing = groups.get(msg.file);
      if (existing) {
        existing.push(msg);
      } else {
        groups.set(msg.file, [msg]);
      }
    }
    const sortedGroups = [...groups.entries()].sort(([a], [b]) => {
      if (a === undefined) return 1;
      if (b === undefined) return -1;
      return a.localeCompare(b);
    });

    const severityOrder = {error: 0, warning: 1, suggestion: 2} as const;

    for (const [file, fileMessages] of sortedGroups) {
      const group = fileMessages
        .slice()
        .sort((a, b) => severityOrder[a.severity] - severityOrder[b.severity]);
      prompts.log.message(styleText('underline', file ?? 'general'), {
        spacing: 0
      });
      for (const msg of group) {
        const location = msg.range
          ? `${msg.range.start.line + 1}:${msg.range.start.column + 1}`
          : '';
        prompts.log.message(
          formatBulletMessage(msg.message, labels[msg.severity], location),
          {spacing: 0}
        );
      }
      prompts.log.message('', {spacing: 0});
    }

    const errorCount = errorMessages.length;
    const warningCount = warningMessages.length;
    const suggestionCount = suggestionMessages.length;
    const fixableCount = visibleMessages.filter(
      (m) => m.fixableBy === 'migrate'
    ).length;
    const parts: string[] = [];
    if (errorCount > 0)
      parts.push(`${errorCount} error${errorCount === 1 ? '' : 's'}`);
    if (warningCount > 0)
      parts.push(`${warningCount} warning${warningCount === 1 ? '' : 's'}`);
    if (suggestionCount > 0)
      parts.push(
        `${suggestionCount} suggestion${suggestionCount === 1 ? '' : 's'}`
      );
    let summary = parts.join(', ');
    if (fixableCount > 0)
      summary += ` (${fixableCount} fixable by \`npx @e18e/cli migrate\`)`;
    prompts.log.message(styleText('dim', summary), {spacing: 0});
  }
  prompts.outro('Done!');

  // Exit with non-zero when messages meet the fail threshold (--log-level)
  if (hasFailingMessages) {
    process.exitCode = 1;
  }
}
