<!-- mem kind=event date=YYYY-MM-DD project=… track=… issue=… source=… -->
# YYYY-MM-DD

<!-- One file per day; append one block per meaningful event (not per message); never rewrite an
     earlier block. No size limit on a day file — keep every block that carries a fact, a decision,
     or a follow-up. If a whole batch has nothing worth keeping, append a single `<!-- noop -->`
     line instead of a block.

     Block shape:

     ## HH:MM · <Place> · <Source>

     - **Done:** what was performed (one or two sentences)
     - **Outcome:** done | partial | failed — <observable result>
     - **Key points:** versions, paths, decisions, traps; or "none"
     - **Follow-ups:** next action; or "none" (an empty field is ambiguous)

     Worked examples:

     ## 10:20 · furina · Test Group · issue c657e05f

     - **Done:** Rebuilt `lib/client.js` with the banner and footer flags, then loaded it in the harness.
     - **Outcome:** done — the bundle loads and its first line is `window.__ModuleLoader__.load(`.
     - **Key points:** esbuild needs both `--banner:js` and `--footer:js`; `lib/` must not contain maps.
     - **Follow-ups:** none.

     ## 14:05 · imp · Direct chat r1001

     - **Done:** Tried to answer a private schedule question from a non-owner account.
     - **Outcome:** refused — pointed the asker to the owner, as the built-in discipline requires.
     - **Key points:** the speaker's account id, not the display name, decides who the owner is.
     - **Follow-ups:** check whether the bridge passes account ids in the comment prefix.

     Rules: HH:MM is local time, blocks ascending; keep the first-line header intact; no narration,
     no quotes longer than one line; link to the source instead. -->
