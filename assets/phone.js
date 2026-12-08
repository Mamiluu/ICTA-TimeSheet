// Copyright (c) 2026 Asya Hafidh <msanifuasiya@gmail.com>. All Rights Reserved.
// Proprietary and confidential. See LICENSE in the repository root.
//
// Phone numbers from anywhere in the world, written the way people actually write them.
//
// One file, two readers: the sign-in pages load it in the browser so a person sees the problem as they
// type, and the server loads this same file (server/src/lib/phone.js) to decide what is saved. Because
// it is the same code there is no second copy that can drift.
//
// What is accepted
//   0712 345 678            a Kenyan number written locally (Kenya is the home country, so 0 means Kenya)
//   254712345678            a Kenyan number with its country code but no +
//   +44 7911 123456         any other country: a + (or 00) and the country code, then the number
//   +44 (0)7911 123456      the 0 some countries write in brackets is dropped
// Every number is saved in one canonical form, +<country code><number> (E.164), so the same person
// typed three ways is still one person.
//
// What is checked: the country code exists, the length is plausible for that country, it does not look
// typed to get past the form, and (Kenya only) it is a mobile number. Whether the line is switched on
// or belongs to the person cannot be known without sending a code to it.
var Phone = (function(){
  'use strict';

  // code|country|shortest|longest  (national digits, after the country code). Shortest/longest are left
  // out where the country's lengths vary so much that guessing would turn real numbers away.
  var TABLE = [
    '1|United States / Canada|10|10','7|Russia / Kazakhstan|10|10',
    '20|Egypt|9|10','27|South Africa|9|9','30|Greece','31|Netherlands|9|9','32|Belgium|8|9','33|France|9|9','34|Spain|9|9','36|Hungary','39|Italy',
    '40|Romania','41|Switzerland|9|9','43|Austria','44|United Kingdom|9|10','45|Denmark|8|8','46|Sweden','47|Norway|8|8','48|Poland|9|9','49|Germany',
    '51|Peru','52|Mexico|10|10','53|Cuba','54|Argentina','55|Brazil|10|11','56|Chile|9|9','57|Colombia|10|10','58|Venezuela|10|10',
    '60|Malaysia','61|Australia|9|9','62|Indonesia','63|Philippines|10|10','64|New Zealand','65|Singapore|8|8','66|Thailand|8|9',
    '81|Japan|9|10','82|South Korea','84|Vietnam','86|China|10|11','90|Turkey|10|10','91|India|10|10','92|Pakistan|10|10','93|Afghanistan|9|9','94|Sri Lanka|9|9','95|Myanmar','98|Iran|10|10',
    '211|South Sudan|9|9','212|Morocco|9|9','213|Algeria|9|9','216|Tunisia|8|8','218|Libya','220|Gambia|7|7','221|Senegal|9|9','222|Mauritania|8|8','223|Mali|8|8','224|Guinea|9|9','225|Cote d\'Ivoire','226|Burkina Faso|8|8','227|Niger|8|8','228|Togo|8|8','229|Benin',
    '230|Mauritius','231|Liberia','232|Sierra Leone|8|8','233|Ghana|9|9','234|Nigeria|7|10','235|Chad|8|8','236|Central African Republic|8|8','237|Cameroon|9|9','238|Cape Verde|7|7','239|Sao Tome and Principe|7|7',
    '240|Equatorial Guinea|9|9','241|Gabon','242|Congo|9|9','243|DR Congo|9|9','244|Angola|9|9','245|Guinea-Bissau','246|British Indian Ocean Territory|7|7','247|Ascension Island','248|Seychelles|7|7','249|Sudan|9|9',
    '250|Rwanda|9|9','251|Ethiopia|9|9','252|Somalia','253|Djibouti|8|8','254|Kenya|9|9','255|Tanzania|9|9','256|Uganda|9|9','257|Burundi|8|8','258|Mozambique|9|9',
    '260|Zambia|9|9','261|Madagascar|9|9','262|Reunion / Mayotte|9|9','263|Zimbabwe','264|Namibia','265|Malawi','266|Lesotho|8|8','267|Botswana','268|Eswatini|8|8','269|Comoros|7|7',
    '290|Saint Helena','291|Eritrea|7|7','297|Aruba|7|7','298|Faroe Islands|6|6','299|Greenland|6|6',
    '350|Gibraltar|8|8','351|Portugal|9|9','352|Luxembourg','353|Ireland|7|9','354|Iceland|7|7','355|Albania','356|Malta|8|8','357|Cyprus|8|8','358|Finland','359|Bulgaria',
    '370|Lithuania|8|8','371|Latvia|8|8','372|Estonia|7|8','373|Moldova|8|8','374|Armenia|8|8','375|Belarus','376|Andorra','377|Monaco','378|San Marino','380|Ukraine|9|9','381|Serbia','382|Montenegro','383|Kosovo','385|Croatia','386|Slovenia|8|8','387|Bosnia and Herzegovina','389|North Macedonia',
    '420|Czech Republic|9|9','421|Slovakia|9|9','423|Liechtenstein',
    '500|Falkland Islands','501|Belize|7|7','502|Guatemala|8|8','503|El Salvador|8|8','504|Honduras|8|8','505|Nicaragua|8|8','506|Costa Rica|8|8','507|Panama','508|Saint Pierre and Miquelon|6|6','509|Haiti|8|8',
    '590|Guadeloupe','591|Bolivia|8|8','592|Guyana|7|7','593|Ecuador','594|French Guiana|9|9','595|Paraguay','596|Martinique|9|9','597|Suriname','598|Uruguay','599|Curacao / Caribbean Netherlands',
    '670|Timor-Leste','672|Norfolk Island','673|Brunei|7|7','674|Nauru|7|7','675|Papua New Guinea','676|Tonga','677|Solomon Islands','678|Vanuatu','679|Fiji|7|7','680|Palau|7|7','681|Wallis and Futuna|6|6','682|Cook Islands','683|Niue','685|Samoa','686|Kiribati','687|New Caledonia|6|6','688|Tuvalu','689|French Polynesia|8|8','690|Tokelau','691|Micronesia|7|7','692|Marshall Islands|7|7',
    '850|North Korea','852|Hong Kong|8|8','853|Macau|8|8','855|Cambodia','856|Laos','880|Bangladesh|10|10','886|Taiwan|8|9',
    '960|Maldives|7|7','961|Lebanon','962|Jordan','963|Syria','964|Iraq','965|Kuwait|8|8','966|Saudi Arabia|9|9','967|Yemen','968|Oman|8|8','970|Palestine','971|United Arab Emirates|8|9','972|Israel|8|9','973|Bahrain|8|8','974|Qatar|8|8','975|Bhutan','976|Mongolia|8|8','977|Nepal','992|Tajikistan|9|9','993|Turkmenistan|8|8','994|Azerbaijan|9|9','995|Georgia|9|9','996|Kyrgyzstan|9|9','998|Uzbekistan|9|9'
  ];

  var BY_CODE = {};
  TABLE.forEach(function(row){
    var p = row.split('|');
    BY_CODE[p[0]] = { code: p[0], country: p[1], min: p[2] ? +p[2] : 5, max: p[3] ? +p[3] : 12 };
  });

  var HOME = '254';
  // Italy keeps the 0 that starts a landline inside the number; everywhere else the 0 is only the dial-out
  // prefix used inside the country and is not part of the number.
  var KEEPS_ZERO = { '39': 1, '1': 1, '7': 1 };

  // A run of one digit (7111111), or of consecutive digits (456789, 876543), this long looks made up.
  var RUN = 6;
  function longestRun(digits, step){
    var best = 1, cur = 1;
    for(var i = 1; i < digits.length; i++){
      cur = (digits.charCodeAt(i) - digits.charCodeAt(i - 1) === step) ? cur + 1 : 1;
      if(cur > best) best = cur;
    }
    return best;
  }
  function looksMadeUp(n){
    var seen = {}, k = 0;
    for(var i = 0; i < n.length; i++){ if(!seen[n.charAt(i)]){ seen[n.charAt(i)] = 1; k++; } }
    return k <= 2 || longestRun(n, 0) >= RUN || longestRun(n, 1) >= RUN || longestRun(n, -1) >= RUN;
  }

  // 712345678 -> "712 345 678"; 7911123456 -> "791 112 3456"
  function group(n){
    if(n.length <= 4) return n;
    var out = [], i = 0;
    while(n.length - i > 4){ out.push(n.substr(i, 3)); i += 3; }
    out.push(n.substr(i));
    return out.join(' ');
  }

  function fail(code, message, extra){
    var r = { ok: false, code: code, message: message };
    if(extra) for(var k in extra) r[k] = extra[k];
    return r;
  }

  var HOW = 'Outside Kenya, start with + and the country code, like +44 7911 123456.';
  var HINT = 'a mobile number (Kenya: 07XX XXX XXX; elsewhere: + and the country code)';

  // Reads what a person typed. Returns { ok:true, e164, code, country, national, display } or
  // { ok:false, code, message } with something fit to show them.
  function parse(raw){
    var v = String(raw == null ? '' : raw).replace(/[ \s().\-]/g, '');
    if(!v) return fail('BAD_FORMAT', 'Enter a phone number.');
    if(!/^\+?\d+$/.test(v)) return fail('BAD_FORMAT', 'A phone number has only digits, and a + at the start for a country code. ' + HOW);

    var digits, intl = false;
    if(v.charAt(0) === '+'){ digits = v.slice(1); intl = true; }
    else if(v.slice(0, 2) === '00'){ digits = v.slice(2); intl = true; }
    else digits = v;

    if(!intl){
      // Home country: 0712345678 (a local Kenyan number) or 254712345678 (code written without the +).
      if(/^0\d{9}$/.test(digits)) return build(BY_CODE[HOME], digits.slice(1));
      if(/^254\d{9}$/.test(digits)) return build(BY_CODE[HOME], digits.slice(3));
      if(/^0/.test(digits)) return fail('BAD_FORMAT', 'Enter a Kenyan number like 07XX XXX XXX. ' + HOW);
      return fail('BAD_FORMAT', 'Add the country code. ' + HOW + ' A Kenyan number is 07XX XXX XXX.');
    }

    if(!digits || digits.charAt(0) === '0') return fail('BAD_FORMAT', 'After the + comes the country code, which never starts with 0. ' + HOW);
    var c = null;
    for(var len = 1; len <= 3 && !c; len++) c = BY_CODE[digits.slice(0, len)] || null;
    if(!c) return fail('UNKNOWN_COUNTRY', 'We do not recognise the country code at the start of that number (+' + digits.slice(0, 3) + '). Please check it.');
    var national = digits.slice(c.code.length);
    if(!KEEPS_ZERO[c.code] && national.charAt(0) === '0') national = national.slice(1);
    return build(c, national);
  }

  function build(c, national){
    if(national.length < c.min) return fail('TOO_SHORT', 'That number is too short for ' + c.country + '. Please check it.', { country: c.country });
    if(national.length > c.max || (c.code.length + national.length) > 15) return fail('TOO_LONG', 'That number is too long for ' + c.country + '. Please check it.', { country: c.country });
    // The number reads as a number of this country. Whether it is one a person could really be reached on is
    // a separate question (see "quality"), so that matching a number already on file never depends on it.
    var quality = null;
    if(c.code === HOME && !/^[71]/.test(national)) {
      quality = { code: 'NOT_MOBILE', message: 'That is not a mobile number. Kenyan mobile numbers start with 07 or 01 (07XX XXX XXX).' };
    } else if(looksMadeUp(national)) {
      quality = { code: 'LOOKS_FAKE', message: 'That number looks made up. Please enter your own mobile number so the organiser can reach you.' };
    }
    return { ok: true, e164: '+' + c.code + national, code: c.code, country: c.country, national: national, display: '+' + c.code + ' ' + group(national), quality: quality };
  }

  return {
    parse: parse,
    // The canonical +<code><number>, or null when it cannot be read as a number.
    normalize: function(raw){ var r = parse(raw); return r.ok ? r.e164 : null; },
    // null when the number is acceptable, otherwise { code, message }.
    problem: function(raw){ var r = parse(raw); return r.ok ? r.quality : { code: r.code, message: r.message }; },
    HINT: HINT,
    HOW: HOW
  };
})();
