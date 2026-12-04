# Serenity Kitchen v0.23.5

- Sync starts automatically when the app opens, resumes, or reconnects and checks for household changes every five seconds while visible.
- Performs a follow-up pull after uploads so changes made on another household device are picked up promptly.
- Hides the first-connection action after the household is initialized.
- Routes the private test site to the SK test API on `svw-production-01.tail96598f.ts.net` and uses separate test sync storage.
- Refreshes the service-worker cache so installed test apps load the corrected endpoint.