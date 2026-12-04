# Local testing

Run the functional and security tests with `npm test`. Use `npm run typecheck:server` to check the server types, `npm run build` to build the frontend, and `npm run build:functions` to compile Pages Functions. Use `npm run migrate:local` to apply migrations to the included local D1 configuration.

Tests use synthetic fixtures. Mock and emulator results describe local behavior. The standalone project has not undergone Cloudflare remote integration testing. Follow the [deployment guide](DEPLOYMENT.md) and use the [isolated testing guide](ISOLATED_ACCEPTANCE.md) to verify your own deployment.
