import { run } from "../workloads.js";
import policy from "./policy.json";
console.log(JSON.stringify(run("balance", policy, process.argv.includes("--confirm"))));
