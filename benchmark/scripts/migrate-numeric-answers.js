#!/usr/bin/env node
'use strict';

const mongoose = require('mongoose');
const { readFileSync } = require('node:fs');

async function run(args) {
    const preview = args.length === 1 && args[0] === '--dry-run';
    if (!preview && !(args.length === 2 && args[0] === '--apply' && /^[a-f0-9]{64}$/.test(args[1]))) {
        throw new Error('Use --dry-run or --apply <preview digest> with one to four source identities on stdin');
    }
    if (!process.env.MONGODB_URI) throw new Error('MONGODB_URI required');
    const sources = JSON.parse(readFileSync(0, 'utf8'));
    await mongoose.connect(process.env.MONGODB_URI, { autoIndex: false, autoCreate: false });
    const { replayAnswers } = require('../src/services/benchmark/numericAnswerReplay');
    const result = await replayAnswers(sources, preview ? null : args[1]);
    console.log(JSON.stringify(result));
}

run(process.argv.slice(2)).catch(error => {
    console.error(error.message);
    process.exitCode = 1;
}).finally(() => mongoose.disconnect());
