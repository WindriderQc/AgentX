#!/usr/bin/env node
'use strict';

const mongoose = require('mongoose');

async function main(args) {
    const preview = args.length === 1 && args[0] === '--dry-run';
    if (!preview && !(args.length === 2 && args[0] === '--apply' && /^[a-f0-9]{64}$/.test(args[1]))) {
        throw new Error('Use --dry-run to preview, then --apply <preview digest>');
    }
    if (!process.env.MONGODB_URI) throw new Error('MONGODB_URI required');
    await mongoose.connect(process.env.MONGODB_URI, { autoCreate: false, autoIndex: false });
    const { replayNumericGrades } = require('../src/services/measurementCoverage/numericReplay');
    const result = await replayNumericGrades({ apply: preview ? null : args[1] });
    console.log(JSON.stringify(result));
}

main(process.argv.slice(2)).catch(error => {
    console.error(error.message);
    process.exitCode = 1;
}).finally(() => mongoose.disconnect());
