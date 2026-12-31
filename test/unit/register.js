// 빌드 없이 src/*.ts 를 바로 require 하기 위한 준비. vscode 모듈은 빈 껍데기로 대체한다.
const fs = require('fs');
const Module = require('module');
const ts = require('typescript');

require.extensions['.ts'] = (module, filename) => {
  module._compile(ts.transpileModule(fs.readFileSync(filename, 'utf8'), {
    compilerOptions: { module: 'commonjs', target: 'ES2020', esModuleInterop: true },
  }).outputText, filename);
};
const load = Module._load;
Module._load = function (request, ...rest) {
  if (request === 'vscode') return { window: {}, workspace: {}, Uri: {} };
  return load.call(this, request, ...rest);
};
