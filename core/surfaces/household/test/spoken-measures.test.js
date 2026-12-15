'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { normalizeSynthesisRequest } = require('../../../src/services/voice/request');
const { speechText } = require('../../../public/js/voice/speech-language');

function french(text) {
  return normalizeSynthesisRequest({ text, language: 'fr', ttsProvider: 'voxcpm' }).text;
}

test('French speech expands signs, decimals and units without changing the displayed reply', () => {
  const text = 'Il fait −12,5 °C. Vent de 32 km/h et humidité de 80 %.';
  const expected = 'Il fait moins douze virgule cinq degrés Celsius. Vent de trente-deux kilomètres par heure et humidité de quatre-vingts pour cent.';
  for (const ttsProvider of ['voxcpm', 'kokoro', 'windows_sapi']) {
    const request = Object.freeze({ text, ttsProvider, language: 'fr' });
    assert.equal(normalizeSynthesisRequest(request).text, expected);
    assert.equal(normalizeSynthesisRequest({ ...request, language: 'en' }).text, text);
    assert.equal(speechText(text), text);
  }
});

test('each fractional digit is audible, including zeros and a signed zero', () => {
  for (const [input, expected] of [
    ['- 5 kg', 'moins cinq kilogrammes'],
    ['- 0,05', 'moins zéro virgule zéro cinq'],
    ['Il fait moins −3 °C.', 'Il fait moins trois degrés Celsius.'],
    ['-7 et −21.', 'moins sept et moins vingt et un.'],
    ['−0.05 et 3,140.', 'moins zéro virgule zéro cinq et trois virgule un quatre zéro.'],
    ['Valeur : -0,00.', 'Valeur : moins zéro virgule zéro zéro.'],
    ['**-1.50°C** et +2 °F.', 'moins un virgule cinq zéro degré Celsius et plus deux degrés Fahrenheit.'],
    ['De − 8 à -2 °C.', 'De moins huit à moins deux degrés Celsius.'],
    ['Il fait moins 1,4 degré Celsius.', 'Il fait moins un virgule quatre degré Celsius.'],
    ['À 12 h, écart de −12 h puis 1,5 h.', 'À midi, écart de moins douze heures puis une virgule cinq heure.']
  ]) assert.equal(french(input), expected, input);
});

test('units agree in French and compound symbols stay together', () => {
  for (const [input, expected] of [
    ['0,05 mm', 'zéro virgule zéro cinq millimètre'],
    ['1 kg, 250 g et 2,5 L', 'un kilogramme, deux cent cinquante grammes et deux virgule cinq litres'],
    ['1 250,5 m et 10cm', 'mille deux cent cinquante virgule cinq mètres et dix centimètres'],
    ['1 ° C, 2 ℃ et 7 °f', 'un degré Celsius, deux degrés Celsius et sept degrés Fahrenheit'],
    ['0 °C et -40°F', 'zéro degré Celsius et moins quarante degrés Fahrenheit'],
    ['2 m², 1 m³ et 5 m/s', 'deux mètres carrés, un mètre cube et cinq mètres par seconde'],
    ['-1 s et 21 min', 'moins une seconde et vingt et une minutes'],
    ['2,5 kWh et 100 W', 'deux virgule cinq kilowattheures et cent watts'],
    ['1 013 hPa et 50 %', 'mille treize hectopascals et cinquante pour cent'],
    ['−0.5V et 30 mA', 'moins zéro virgule cinq volt et trente milliampères']
  ]) assert.equal(french(input), expected, input);
});

test('codes, versions, dates, ranges and ordinary lists keep their meaning', () => {
  for (const text of [
    'Code B2.7, version 2.5, v3.1.4 et 192.0.2.1.',
    'Le 2026-12-14, de 5-10 km. Fichier /tmp/3.5.wav.',
    'Code 23h et 3 s’il vous plaît.',
    'A12, 1.2.3, 1,2,3,4,5 et 9-8-8.',
    '1, 2, 3, 4, 5. Lot 123, référence 12.3.',
    '32 Mo et 10 mmHg, 25 kg/m² et 8 kWh/jour.'
  ]) assert.equal(french(text), text);
  assert.equal(french('- 5 kg de pommes\n- 2 kg de poires'), 'cinq kilogrammes de pommes\ndeux kilogrammes de poires');
});
