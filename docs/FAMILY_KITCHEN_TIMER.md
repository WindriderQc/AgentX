# Shared kitchen timer

Start, check, extend or cancel the shared kitchen timer by talking to or typing
to Nestor Famille. Nestor interprets the current conversation and calls the
scoped Core tool, rather than matching a list of commands. A question like
“Combien il reste?” can be about the timer or a different subject. Gardien does
not have timer write access. Nestor reports only what Core confirms. Eligible
Famille turns use the existing tool-capable conversation lane.

On the dedicated Hermes profile, an explicit standalone question about time
remaining on the kitchen timer requires a fresh Core reading. When the local
primary grants that tool, Core returns its status once and suppresses any
unverified model guess before speech. This check cannot change the timer.
Ambiguous follow-ups keep the contextual path.

The same timer is visible in Super Dad. Say or type a standalone command that
names the timer, such as “Pars une minuterie de cinq minutes”, “Combien il
reste sur la minuterie?”, “Ajoute trente secondes à la minuterie” or “Annule
la minuterie”. Core handles these commands and returns the confirmed result to
the personal conversation. They work with any of Super Dad's conversation
engines, including Hermes.

In Famille and Super Dad, a verified local AgentX model can use the same
tool in context, for example to extend a timer mentioned on the previous
turn. Core checks the selected model before adding the tool and again before
returning its result. A cloud-backed alias or an unverified target receives
neither the tool nor its result. The standalone Super Dad commands above run
inside Core and send no timer request to the selected conversation engine.

Core owns one timer. A second start does not overwrite it. Start duration is
one second to 24 hours; adding time updates the existing timer and cannot put
more than 24 hours on the clock. Core keeps the last 1,024 mutation request identities across timer replacements,
so retried starts, extensions, and cancellations cannot change a replacement
timer within that history. The panel uses the same Core deadline that the tool
reports. Reloading the panel or restarting Core with the same database does
not restart the countdown. There is no second timer store or separate worker.

At expiry, a visible browser that can play audio can claim the alert from Core
within one minute. The browser plays three short beeps over about one second,
including during Nestor's reply. The interface that started the timer has the
first five seconds to play it. After that, a visible browser in the other
interface can claim it. Core records one claim atomically before playback.
Reloads and multiple tabs cannot duplicate the alert. If the
browser is closed, offline, blocked from playing sound, or loses the claim
response, an audible alert is not guaranteed. The finished countdown remains
visible for the one-minute alert window, then disappears in Famille and Super
Dad even after a reload. Core still reports that the timer is finished until
it is replaced. Browser autoplay policy can require prior interaction.

Acceptance commands (run from the product root):

```sh
npm run test:prepare --prefix core
npm test --prefix core -- --runTestsByPath tests/services/familyKitchenTimer.test.js
node --test core/surfaces/household/test/family-kitchen-timer.test.js
node core/tests/browser/nestorFamilyKitchenTimerJourney.cjs
```

For the browser fixture, make Playwright/Chromium available; use
`AGENTX_PLAYWRIGHT_MODULE` and `AGENTX_BROWSER_EXECUTABLE` if installed in
non-default locations. The fixture uses the actual Famille and Super Dad pages,
an isolated Core clock and store, and simulated speech. Chromium renders the
alert waveform offline.
