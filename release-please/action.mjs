// Runs the release-please action's step (step.mjs) for action.yml: exits with
// the command's status, or 2 with an error annotation when the step cannot
// run it (an input it refuses, a failed install).
import { annotation } from './outputs.mjs';
import { main } from './step.mjs';

try {
  process.exitCode = await main();
} catch (err) {
  console.log(annotation('error', 'release-please', err.message));
  process.exitCode = 2;
}
