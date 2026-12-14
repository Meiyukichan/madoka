#!/usr/bin/env node
/**
 * summarize.mjs — 把 verify.mjs 的 JSON 报告压成一行行结论，方便对比。
 *   node dsh-pwa/summarize.mjs .tmp/report-3082.json
 */
import { readFileSync } from 'node:fs';

for (const path of process.argv.slice(2)) {
	const report = JSON.parse(readFileSync(path, 'utf8').replace(/^\uFEFF/, ''));
	const errors = report.installabilityErrors;
	const lines = [
		`file            ${path}`,
		`target          ${report.target}`,
		`title           ${JSON.stringify(report.title)}`,
		`installable     ${Array.isArray(errors) && errors.length === 0 ? 'YES (no errors)' : JSON.stringify(errors)}`,
		`manifest        ${report.manifest.url || '(none)'}  parseErrors=${JSON.stringify(report.manifest.parseErrors)}`,
		`serviceWorker   supported=${report.serviceWorker.supported} controlled=${report.serviceWorker.controlled} regs=${JSON.stringify(report.serviceWorker.registrations)}`,
		`consoleErrors   ${report.consoleErrors.length}`,
	];
	if (report.consoleErrors.length > 0) lines.push(`  first         ${report.consoleErrors[0].slice(0, 160)}`);
	lines.push(`body            ${JSON.stringify((report.bodyPreview ?? '').replaceAll('\n', ' | ').slice(0, 220))}`);
	console.log(lines.join('\n') + '\n');
}
