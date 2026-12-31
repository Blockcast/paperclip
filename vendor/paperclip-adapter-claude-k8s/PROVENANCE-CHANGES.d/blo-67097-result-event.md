`src/server/pod-log-redactor.ts`, `src/server/pod-log-redactor.test.ts` (BLO-67097):

- When a rule throws on a string of a JSON line, only that string is withheld. The whole line was withheld before, so a result event could lose the run's outcome, usage, cost and session id.
- Values nested deeper than 1000 levels are withheld, so neither the walk nor the output can overflow the stack.
- The filter compares real paths before it starts, so it also runs from a config folder that is a symlink.
