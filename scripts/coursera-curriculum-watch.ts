import { readFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { curriculumWatch } from '@/lib/coursera/curriculumWatch';
import demo from '@/lib/coursera/curriculumWatch/demo.json';

try {
  const { values } = parseArgs({ options: {
    demo: { type: 'boolean' },
    input: { type: 'string' },
    journal: { type: 'string' },
  } });
  if ((values.demo && values.input) || (!values.demo && !values.journal)) {
    throw new Error('Usage: --demo | --journal <directory> [--input <pages.json> | --demo]');
  }
  const pages = values.demo ? demo : values.input ? JSON.parse(readFileSync(values.input, 'utf8')) : [];
  const report = curriculumWatch(pages, values.journal);
  process.stdout.write(JSON.stringify(report, null, 2) + '\n');
  if (report.resume) process.exitCode = 2;
} catch (error) {
  console.error(error instanceof SyntaxError ? 'Malformed catalog JSON' : (error as Error).message);
  process.exitCode = 1;
}
