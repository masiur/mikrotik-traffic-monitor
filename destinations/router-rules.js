// Prints the RouterOS script for the TLS SNI rules. Usage: npm run -s router-rules > router-rules.rsc
process.stdout.write(require("./core").routerScript());
