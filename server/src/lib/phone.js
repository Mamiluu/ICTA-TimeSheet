// Copyright (c) 2026 Asya Hafidh <msanifuasiya@gmail.com>. All Rights Reserved.
// Proprietary and confidential. See LICENSE in the repository root.
//
// Phone number reading for the whole world. The rules live in assets/phone.js, which the sign-in pages
// also load in the browser, so what a person is told as they type and what the server accepts come from
// the very same file. This only loads it.

import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const file = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..', 'assets', 'phone.js');
const sandbox = {};
vm.runInNewContext(fs.readFileSync(file, 'utf8'), sandbox, { filename: file });

export const Phone = sandbox.Phone;
