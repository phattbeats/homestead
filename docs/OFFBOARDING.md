# Removing someone from Homestead

`scripts/offboard-user.js` exports and deletes one user. It covers Homestead only; other apps you run need their own steps.

1. **Block sign-in first.** If you use an identity provider, set the account inactive there and end its sessions. An existing Homestead cookie session lasts until it expires or the user is deleted.
2. **Dry run** (the default). Lists every table that references the user:
   `DATA_DIR=/data node scripts/offboard-user.js --username NAME`
3. **Export.** Password, token and push-key columns are redacted:
   `DATA_DIR=/data node scripts/offboard-user.js --username NAME --export out.json`
   Uploaded media is listed in the export but not copied. Copy those files from `DATA_DIR` by hand.
4. **Delete**, once the export is confirmed:
   `DATA_DIR=/data node scripts/offboard-user.js --username NAME --export out.json --delete`
   It refuses to run without a written export and never deletes the owner.

Left behind: mentions of the person in other people's posts, and backups until they age out.

Test: `node --require ./scripts/_test-bootstrap.js scripts/test-offboard-user.js`.
