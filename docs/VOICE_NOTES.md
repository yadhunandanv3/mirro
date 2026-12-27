# Voice to sticky notes (Phase 10, bonus)

A microphone button in the board toolbar opens a small panel. The person presses **Start**, speaks, presses **Stop** (or the browser ends the utterance), checks or edits the transcript and presses **Create sticky**. One confirmed transcript becomes exactly one sticky note at the middle of what is visible on the canvas.

![Listening](screenshots/phase10/01-voice-listening.png) ![Editable transcript](screenshots/phase10/02-voice-transcript.png) ![Phone layout](screenshots/phase10/03-voice-phone.png)

## How it works
| Part | File |
|---|---|
| Speech controller (feature detection, one attempt at a time, late callbacks ignored, no automatic restart) | `client/src/voice/speech.js` |
| Panel: states, transcript editing, placement, accessibility | `client/src/voice/VoicePanel.jsx` |
| Toolbar button (owners and editors only) and mounting | `client/src/components/board/Toolbar.jsx`, `BoardWorkspace.jsx` |
| Note creation | `createSticky(doc, point, { userId, origin, text })` in `client/src/canvas/operations.js` (the existing operation, with an optional `text`) |

* **Nothing new on the server.** The note is an ordinary Yjs sticky created with `localOrigin('create-voice-sticky')`: one undo step, live for everyone, saved through the normal durable path, kept in the offline outbox if the connection is down, and checked by the server's usual write permission. No API, schema, protocol, worker or Gemini involvement, no dependency.
* **States:** Ready, Requesting microphone permission, Listening (red indicator, live interim words), Review (editable transcript), Creating, Success, Error (denied, no microphone, no speech, network, language, unavailable, unsupported browser).
* **Never automatic:** recognition starts only after a click on Start or Try again, listens for one utterance and is never restarted by the code. Interim results are displayed and never create anything. A double click or a repeated callback creates one note.
* **Leaving the feature** (Cancel, Escape, Close, another board, sign-out, losing the edit role) aborts the recognition, which releases the microphone, and ignores any late callback.
* **Limits:** the transcript may be up to 10,000 characters (the existing text limit); empty or whitespace-only text cannot be created.
* **Placement:** the centre of the canvas in world coordinates (`screenToWorld` of the canvas centre), so it follows pan and zoom. Further notes from the same panel step 28 world units diagonally so they do not hide each other. The new note is selected.

## Privacy
Speech recognition is performed by the browser. In Chrome and Edge the audio is sent to the browser vendor's recognition service (for example Google or Microsoft); Mirro cannot change that and says so in the panel. Mirro does not record, upload or store audio, does not send audio or transcripts to Gemini or any other service, and keeps the transcript only in the panel until it is confirmed; the confirmed note is ordinary board content visible to everyone with access.

## Browser support
| Browser | Status |
|---|---|
| Chrome, Edge (desktop and Android) | Supported through `webkitSpeechRecognition`; needs HTTPS (or localhost) and the microphone permission. |
| Safari (macOS, iOS) | The API exists (prefixed); behaviour depends on the version and on Siri and dictation settings. Not verified here. |
| Firefox | No SpeechRecognition: the panel explains this and offers nothing to start. |
Not universal: recognition quality, languages and availability are decided by the browser. The language used is the browser's language.

## Tests
* `tests/unit/voice-capture.test.js`: the controller with a fake recognizer (states, interim versus final, errors, no restart, late callbacks, cancel and destroy).
* `tests/e2e/specs/voice.spec.js`: the real panel in the real board with a controlled recognizer (`tests/e2e/lib/fakeSpeech.js`): roles, flow, edited transcript, exactly once, placement after pan and zoom, undo and redo, persistence, another participant, cancel, Escape, late callbacks, leaving the board, errors, limits, unsupported browser, role downgrade, desktop and phone layout.
* These tests **simulate** what a browser reports. They do not use a microphone or a speech service. Real recognition is checked with the manual checklist below.

## Manual Chrome microphone checklist (after deployment)
Use Chrome on the deployed site (HTTPS), a board you own, a quiet room and a working microphone.
1. Sign in, open a board. The microphone button is at the bottom of the left toolbar. (As a viewer or commenter on a shared board it must not exist.)
2. Click it. The panel says Ready and shows the privacy note. The browser has NOT asked for the microphone yet.
3. Click **Start**. Chrome asks for microphone access: choose **Allow**. The panel shows "Listening" with a red dot.
4. Say: "Call the supplier about the delivery dates". Words appear while you speak (grey while uncertain).
5. Pause or click **Stop**. The transcript appears in an editable box. No note exists yet.
6. Change one word, click **Create sticky**. One yellow note appears in the middle of your view with your text and is selected.
7. Press Ctrl+Z: the note disappears. Ctrl+Y (or Ctrl+Shift+Z): it returns. Reload the page: it is still there.
8. Open the board as a second person (another browser or account): the note appeared live.
9. Pan and zoom to another area and add another voice note: it appears in the middle of the new view.
10. Click Start and then **Cancel** while listening; press Start and then **Esc**: the red recording indicator in the browser tab disappears each time and no note is created.
11. Block the microphone (lock icon, Microphone, Block) and click Start/Try again: the panel explains how to allow it. Unblock and try again.
12. Click Start and stay silent for about 10 seconds: "No speech was heard" and a Try again button; nothing restarts by itself.
13. Switch off Wi-Fi and click Start: a clear network message (Chrome needs a connection for recognition).
14. While listening, navigate back to the dashboard: the tab's recording indicator goes away.
15. Open the board in Firefox: the panel says voice notes are not available in this browser.
16. On a phone (Chrome on Android): the panel sits right of the toolbar, fully on screen, and Start/Stop/Create are reachable.
