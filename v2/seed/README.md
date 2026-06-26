# Seed sounds (dev only — not loaded by default)

The app ships with an **empty library**. Users add their own WAVs via import or drag-and-drop.

This folder is optional for local development. Nothing here is imported automatically on launch.

To test imports manually, use the in-app import flow or wire up a one-off script against `files.importWav` + `db.createSound`.

## Optional metadata — `manifest.example.json`

Example manifest format if you build your own import tooling:

```json
{
  "keys-loop.wav": {
    "name": "Midnight Keys",
    "bpm": 142,
    "bars": 8,
    "keyRoot": 9,
    "keyQuality": "min",
    "tags": ["keys", "melodic"],
    "folder": "Melodics"
  }
}
```

- **`keyRoot`:** 0 = C, 1 = C#, … 11 = B  
- **`keyQuality`:** `"maj"` or `"min"`  
- **`noKey`:** `true` for drums/perc (overrides key fields)  
- **`folder`:** folder name to assign on import  

Keys in the manifest match the **filename** (with or without `.wav`).
