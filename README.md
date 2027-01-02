# listen 

A browser-based tool for turning EPUB ebooks into audiobooks. All processing happens locally in the browser: no backend, no file uploads, and no account required. You provide your own API key for a speech service.

## Features

- Parse EPUB files, detect chapters, and clean up the text for reading aloud
- Split long chapters into manageable chunks for synthesis
- Export individual MP3 chapters or a single M4B audiobook with chapter markers
- Use several API keys for a provider with daily limits: requests rotate across keys, and generation resumes from saved chunks after an interruption
- Keep settings and credentials stored locally on your device

## Getting started

Requires Node.js 20 or newer.

```bash
npm ci
npm run dev
```

Open the local URL printed by Vite to use the app.

## Scripts

| Command | Description |
| --- | --- |
| `npm run dev` | Start the development server |
| `npm run build` | Type-check and produce a production build in `dist/` |
| `npm run preview` | Preview the production build locally |
| `npm run typecheck` | Run TypeScript type checking only |
| `npm test` | Run the test scripts (MP3/M4B tests require `ffmpeg` and `ffprobe`) |
| `npm run make:test-epub` | Generate a sample EPUB for testing |

## Deployment

The repository includes a GitHub Actions workflow that builds the app and publishes it to GitHub Pages on every push to `main`. Pages must be enabled in the repository settings with **GitHub Actions** as the source.

## License

Not specified.
