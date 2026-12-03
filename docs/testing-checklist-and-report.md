# MJ Assistant — Section 17 Testing Checklist & Verification Report

Implements the **Phase 7** and **Testing Requirements (16 items)** from Section 17 of the MJ Assistant specification.

> **Honest Scope Disclosure:**
> - **Implemented Capabilities:** Gemini-primary chat & realtime voice (with zero-cost Ollama/Groq failover), permission-gated AI function calling (`toolCalling` OFF by default), Privacy & Permissions Center, session revocation/CSRF/brute-force hardening, and guarded Windows Tauri 2 Desktop Companion.
> - **Still Deferred / OFF:** Cross-session long-term persistent memory (`memoryAccess`), cloud document parsers (`cloudFileProcessing`), and scheduled automation (`optionalAutomation`) remain **strictly OFF**.
> - **Mocked vs Live Boundaries:** Automated Vitest tests exercise backend endpoints, SQLite persistence, cost/budget logic, voice state machine/codec, tool registry/confirmations, React UI rendering, and error mapping using mocked HTTP/SSE streams and in-memory SQLite (`DATABASE_URL=:memory:`). Live Gemini/OpenWeather/xAI inference requires real runtime API keys, and native Rust/Tauri compilation (`cargo test` / `cargo clippy`) runs in Windows CI (`windows-latest`) or on a Windows host with Rust + MSVC Build Tools.

---

## Section 17 — 16-Point Verification Matrix

| # | Requirement | Status | Verification Evidence |
|---|---|---|---|
| 1 | Dashboard loads correctly | Verified (Build + SSR/UI + Live HTTP) | `apps/web/vite.config.ts` build, lazy route splitting, `tests/frontend.ui.test.tsx`, HTTP `GET /` on built production server |
| 2 | Grok API connection works | Verified (Mocked + Live Probe Endpoint Ready) | `tests/xaiClient.test.ts`, `tests/monitoringDelivery.test.ts` (`POST /api/usage/connectivity` against mocked `/v1/models` & `/v1/responses`). Live external `api.x.ai` call not run without real key. |
| 3 | Text conversation works | Verified (Mocked upstream SSE + SQLite) | `tests/server.integration.test.ts` (`POST /api/conversations`, `/messages`, `/regenerate`, `tests/xaiClient.test.ts`) |
| 4 | Streaming works | Verified (Mocked SSE frame parser & route) | `tests/xaiClient.test.ts` (split SSE chunks, `event: delta` / `done` / partial abort preservation) |
| 5 | Microphone permissions work | Verified (State Machine + Privacy Gate) | `tests/privacyDesktop.test.ts` (`microphoneAccess: false` -> `403 PERMISSION_DENIED` + `wakeWordStandby` reset), `tests/frontend.ui.test.tsx` (`MicActiveBanner`), manual Chrome/Edge mic permission flow documented in `docs/stage-2-voice-and-testing.md` |
| 6 | Voice input works | Verified (Codec/Resampler/STT Route Mocked) | `tests/voice.test.ts` (48kHz -> 24kHz PCM16 round-trip + `/v1/stt` multipart upload), `tests/monitoringDelivery.test.ts` (`/api/voice/stt` cost/error logging). Live browser mic -> `wss://api.x.ai/v1/realtime` requires real key & browser hardware. |
| 7 | Voice output works | Verified (Client Secret + TTS Route Mocked) | `tests/server.integration.test.ts` (`/api/voice/client-secret` + `/api/voice/tts`), `tests/voice.test.ts` |
| 8 | Bengali and English conversations work | Verified (Prompt Instructions & Route Persistence Mocked) | `tests/voice.test.ts` (Bengali script `হ্যালো MJ` & Banglish instructions), `tests/database.test.ts` (`Banglish`), `tests/server.integration.test.ts` (Bengali `/api/voice/tts`) |
| 9 | Conversation history persists correctly | Verified (SQLite + Drizzle WAL) | `tests/database.test.ts` (create, search, rename, delete, context turn filtering), `tests/server.integration.test.ts` |
| 10 | Memory can be created and deleted | **Deferred (Stage 3)** | Intentionally locked OFF (`memoryAccess: false` in `DEFAULT_PERMISSIONS_STATE`); UI explicitly labels Stage 3 Planned/Deferred |
| 11 | Tools follow authorization rules | **Verified (Server Tool Registry + Single-Use Confirmation + Prompt-Injection Guards)** | `tests/toolCalling.test.tsx`, `tests/desktopTools.test.tsx`, `tests/webAndWorkspaceTools.test.tsx`, `tests/p0Blockers.test.ts` (client `confirmed:true` bypass blocked, single-use bound `confirmationId`, dynamic risk on `close_approved_app`/`press_shortcut`/`window_action`, YouTube 5/min cap, per-turn 5-call cap, untrusted-output escalation) |
| 12 | Files are validated correctly | **Verified (Realpath + Symlink/Reparse Guard + Sensitive-File Denylist)** | `tests/privacyDesktop.test.ts`, `tests/webAndWorkspaceTools.test.tsx`, `tests/p1Hardening.test.ts` (`realpathSync` + `path.relative`, `.env`/`.pem`/`.key`/`.ssh`/browser-profile denylist, `O_NOFOLLOW` bounded read, production `ENABLE_SERVER_FILE_TOOLS=false`, Rust `is_reparse_or_symlink`) |
| 13 | API credentials are not exposed | Verified (Automated Integration + Bundle Scan) | `tests/server.integration.test.ts`, `tests/privacyDesktop.test.ts` (export exclusion), `.env.example` check, built bundle regex scan on `apps/web/dist/assets/*.js` |
| 14 | Desktop permissions are enforced | **Verified (Backend/Shared Guardrails + Rust Native Dialogs; Rust CI on `windows-latest`)** | `tests/privacyDesktop.test.ts`, `tests/desktopTools.test.tsx`, `tests/p0Blockers.test.ts`, `tests/p1Hardening.test.ts`, `tests/p2Correctness.test.ts` (all OS capabilities ship `false`, native OS Yes/No dialog for enabling permissions and destructive actions, shared `packages/shared/policy/blocked-executables.json`, Windows verbatim path stripping; native `cargo test` runs on `windows-latest` CI) |
| 15 | Error states are understandable | Verified (Shared Mapper & HTTP Routes) | `packages/shared/src/errors.ts`, `tests/xaiClient.test.ts` (`401`/`402`/`404`/`429`/`503`/network), `tests/privacyDesktop.test.ts` (`403`/`409`) |
| 16 | Web and desktop interfaces are responsive | Verified (Tailwind Responsive Layout + React Render Checks) | `Sidebar`, `HomeDashboard`, `ChatWorkspace`, `UsageDashboardView`, `DesktopView`, `PrivacyCenterView`, `SettingsView` responsive grid classes rendered in `tests/frontend.ui.test.tsx`; manual Chrome/Edge visual check recommended on device viewports |

---

## Rust Unit Tests (`apps/desktop/src-tauri`)

Executed automatically by `.github/workflows/ci.yml` (`rust-windows` job on `windows-latest`):

- **`src/permissions.rs`**:
  - `blocks_lolbins_interpreters_and_script_extensions` (loads canonical `packages/shared/policy/blocked-executables.json`)
  - `enforces_absolute_exe_path_validation` (including `\\?\C:\Users\x\app.exe`, `C:\Users\O'Brien\R&D\App$1.exe`, `v1..2.exe`, and rejecting `\\?\UNC\server\share\a.exe`)
  - `handles_windows_verbatim_and_protected_paths_cross_platform` (verbatim & multi-drive `Windows`/`Program Files`/`ProgramData`, `C:\Windows\..`, `a..b.txt`)
  - `canonicalize_clean_strips_verbatim_prefix_on_windows_fs` (`#[cfg(windows)]`)
  - `normalizes_valid_domains_and_rejects_malformed`
  - `desktop_permissions_default_ships_all_capabilities_off`
- **`src/desktop_actions.rs`**:
  - `permission_enable_requires_native_confirmation_but_disable_is_free`
  - `warns_when_approving_shared_public_suffix_hosts` (`github.io`, `vercel.app`, etc.)
  - `rejects_url_bypasses_and_allows_exact_and_subdomains`
- **`src/desktop_controls.rs`**:
  - `validates_volume_and_brightness_bounds`
  - `enforces_allowlisted_shortcuts_only`
  - `rejects_control_chars_and_oversized_type_text`
  - `validates_window_and_power_actions_and_confirmation_gate`
  - `matches_allowlisted_process_executable_case_insensitively` (plus confirmation message formatting helpers)

---

## Verification Commands Run

```bash
npm run typecheck
npm test
npm run build
npm run db:migrate
npm run audit:deps
```

Refer to [deployment-guide.md](deployment-guide.md) for production launch and live `api.x.ai` manual smoke test steps once `XAI_API_KEY` is configured.
