import { run } from "../workloads.js";
import policy from "./policy.json";
console.log(JSON.stringify(run("cache", policy, process.argv.includes("--confirm"))));
