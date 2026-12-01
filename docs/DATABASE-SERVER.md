# قاعدة البيانات والخادم — مِعيار

## 1. النطاق

هذه الوثيقة تصف **طبقة البيانات الموسعة** التي تعمل على خادم PostgreSQL مستقل عن تطبيق الويب الثابت. التطبيق المنشور على GitHub Pages لا يتصل بالقاعدة وقت التشغيل؛ يقرأ لقطة قواعد **مولّدة من القاعدة** (`src/database/generated/rules.json`) تحمل إصدارًا وبصمة SHA-256 وحالة تحقق ومرجعًا لكل سجل.

الهدف هو استيعاب مئات الآلاف من سجلات المنتجات والمواد، مع الحفاظ على المصدر والإصدار وإمكانية التتبع، لا الوصول إلى رقم كبير بأي ثمن.

```
قاعدة المعرفة المنسّقة (src/database)
  → حزمة JSON موحّدة (data/raw/curated-kb.json)
  → مستورد curated-kb (نفس بوابة الترخيص وstaging)
  → PostgreSQL (سجلات manually_verified)
  → rules:export
  → rules.json + evidence.json + manifest.json
  → تطبيق الويب الثابت
```

## 2. المتطلبات

- PostgreSQL 15 أو أحدث.
- الامتدادان `pgcrypto` (لتوليد UUID) و`pg_trgm` (للبحث التقريبي). يُنشئهما المخطط تلقائيًا، وقد يحتاج المستخدم صلاحية إنشاء امتدادات.
- Node.js 20+ لتشغيل المستورد وواجهة البحث.
- `DATABASE_URL` بصيغة `postgres://user:password@host:5432/miyar`.

## 3. الترحيل

```bash
export DATABASE_URL="postgres://miyar:secret@localhost:5432/miyar"
npm run db:migrate
```

ينفّذ `ingestion/migrate.ts` الملفين `db/schema.sql` ثم `db/views.sql` داخل معاملة واحدة. أي فشل يتراجع بالكامل. لا حاجة إلى `psql` محلي.

> المخطط يستخدم `CREATE ... IF NOT EXISTS` و`DO $$ ... EXCEPTION WHEN duplicate_object`، لذلك إعادة الترحيل آمنة، لكنها **لا** تنفّذ ترقيات هجرة تلقائية للأعمدة. تغيير بنية جدول قائم يحتاج ملف هجرة مستقلًا ومراجعة.

## 4. وحدات المخطط

| الوحدة | الجداول | الغرض |
|---|---|---|
| الهوية والمصادر | `jurisdictions`, `source_registry`, `source_documents`, `source_versions`, `data_import_logs`, `staging_records` | من أين جاءت القيمة، وأي إصدار، وهل الترخيص يسمح بها. |
| المراجع | `knowledge_references` | الوثائق التي تستشهد بها القواعد، منفصلة عن مصدر الاستيراد. |
| المواد | `chemical_substances`, `substance_identifiers`, `substance_synonyms` | مادة كيميائية واحدة بمعرّف داخلي، مع CAS/EC/E/INS/INCI/PubChem/InChIKey وأسماء متعددة. |
| الاستخدام الغذائي | `food_additives`, `food_products`, `food_ingredients` (عرض), `nutrient_composition` | الإضافات والمنتجات الغذائية ونصوص مكونات الملصقات والتركيب الغذائي منفصلة عن المواد. |
| الاستخدام التجميلي | `cosmetic_ingredients`, `cosmetic_products`, `cosmetic_regulations` (عرض), `product_label_records` | المكونات والمنتجات التجميلية والشروط التنظيمية التجميلية ونص الملصق الخام. |
| التنظيم والعلم | `regulatory_limits`, `scientific_assessments`, `toxicological_endpoints` | شروط لكل ولاية قضائية، وآراء علمية، ونقاط سمية. |
| التدقيق | `record_audit_log` | قبل/بعد لكل إدراج أو تحديث أو دمج أو رفض. |

### 4.1 قواعد ثابتة

1. **مادة واحدة، استخدامات متعددة.** `chemical_substances` هي الهوية؛ `food_additives` و`cosmetic_ingredients` سجلان منفصلان يمكن أن يشيرا إلى المادة نفسها.
2. **المنتج ليس دليلًا.** `food_products` و`cosmetic_products` بيانات كتالوج وصفية، وليست تقييمًا صحيًا.
3. **الحد التنظيمي مرتبط بولاية قضائية.** لا يُدمج حد الاتحاد الأوروبي مع حد الدستور الغذائي في قيمة واحدة. التعارض يُحفظ في صفوف منفصلة ويظهر في `v_regulatory_conflicts`.
4. **لا كتابة بلا مصدر.** كل صف إنتاج يحمل `source_id` و`source_version_id` و`retrieved_at` (وحيث ينطبق `source_document_id` و`source_record_id`).
5. **لا تحديث صامت.** المستورد يقارن بصمة السجل (`metadata._record_hash` أو `record_hash`) ويتخطى غير المتغير، ويكتب `record_audit_log` عند التغيير.
6. **التحقق ليس ادعاءً.** كل سجل يبدأ `unverified`. لا يتحول إلى `manually_verified` إلا بمراجعة بشرية.

### 4.2 الحالات والقيم

- `verification_state`: `unverified`, `machine_checked`, `manually_verified`, `disputed`, `deprecated`.
- `license_status`: `verified`, `needs_review`, `restricted`, `unknown`.
- `legal_status`: `prohibited`, `restricted`, `permitted`, `conditional`, `not_listed`.
- `limit_kind`: `prohibition`, `max_concentration`, `max_level`, `condition`, `labelling`, `other`.

## 5. سجل المصادر وبوابة الترخيص

الملف `ingestion/sources.json` هو سجل بشري المراجعة، ويُزامَن مع `source_registry` في كل تشغيل.

| حالة الترخيص | القرار | أين تُكتب البيانات |
|---|---|---|
| `verified` | مسموح | staging ثم جداول الإنتاج |
| `needs_review` | مسموح بحدود | staging فقط، ولا تُرقّى تلقائيًا |
| `restricted` | مرفوض | لا شيء |
| `unknown` | مرفوض | لا شيء |

قاعدة `needs_review` ليست شكًا في جودة المصدر، بل في حق إعادة الاستخدام. لا يغيّر المستورد الحالة تلقائيًا؛ يعدّلها مشرف بعد توثيق الترخيص.

المصادر الحالية:

| المفتاح | الترخيص | المستورد | الحالة (تشغيل 2026-12-01) |
|---|---|---|---|
| `usda-fdc` | verified (عمل حكومي أمريكي) | `usda-fdc-jsonl` | منفّذ — 13,649 منتجًا (SR + Foundation + FNDDS) |
| `anses-ciqual` | verified (Licence Ouverte 2.0) | `anses-ciqual-xml` | منفّذ — 3,185 صنفًا |
| `uk-cofid` | verified (OGL v3.0) | `uk-cofid-xlsx` | منفّذ — 2,887 صنفًا |
| `eu-cosing` | verified (قرار 2011/833/EU) | `eu-cosing-csv` | منفّذ — 29,208 مكوّنًا فريدًا من 33,588 سجلًا |
| `pubchem` | verified (معرّفات وخصائص) | `pubchem-jsonl` | منفّذ — 65 مادة |
| `sccs` | verified (قرار 2011/833/EU) | `sccs-csv` | منفّذ — 54 رأيًا |
| `fda-cosmetics` | verified (عمل حكومي) | `fda-cosmetics-csv` | منفّذ — 10 مداخل `machine_checked` (خارج اللقطة) |
| `open-food-facts` / `open-beauty-facts` | verified (ODbL + CC BY-SA) | `open-*-jsonl` | عند الطلب — واجهة الباركود v3 |
| `curated-kb` | verified (تجميع داخلي) | `curated-kb` | منفّذ — 56 مرجعًا و21 إضافة و50 مكوّنًا |
| `efsa-openfoodtox` | needs_review (CC BY-ND 4.0) | `efsa-openfoodtox-xlsx` | staging — 15,333 صفًا |
| `jecfa` | needs_review (CC BY-NC-SA) | `jecfa-csv` | staging — 6,552 فهرسًا |
| `codex-gsfa` | needs_review (شروط FAO) | `codex-gsfa-csv` | محجوب — لا ملف مجمّع، وصفحات FAO ترد 403 |
| `fao-infoods` | needs_review (شروط FAO) | `fao-infoods-csv` | محجوب — لا توزيع آلي |
| `echa` | needs_review (إشعار ECHA) | `echa-csv` | محجوب — لا واجهة تصدير عامة (403) |
| `cir` | restricted | `cir-linked-json` | مرفوض |

## 6. المستوردات المنفّذة

| المفتاح | الملف المتوقع | الكيان | ما لا يفعله |
|---|---|---|---|
| `usda-fdc-branded` | `branded_food.csv` أو `.csv.gz` | `food_product` | لا يربط `food_nutrient.csv`، ولا يستنتج قيمًا غذائية. |
| `open-food-facts-jsonl` | `.jsonl` أو `.jsonl.gz` | `food_product` | لا يفسّر Nutri-Score/NOVA، ولا يرفع الصور، ويحفظ النص الخام للمراجعة. |
| `open-beauty-facts-jsonl` | `.jsonl` أو `.jsonl.gz` | `cosmetic_product` | لا يستنتج تراكيز من ترتيب INCI. |
| `eu-cosing-csv` | تصدير CSV بفاصلة أو فاصلة منقوطة | `cosmetic_ingredient` | لا يحوّل نص القيود إلى `regulatory_limits`؛ يحفظه في `metadata` للمراجعة. |
| `curated-kb` | `curated-kb.json` المولّد من `src/database` | `reference`, `food_additive`, `cosmetic_ingredient`, `regulatory_limit`, `scientific_assessment`, `toxicological_endpoint` | لا يخترع حقولًا غائبة؛ يحفظ السجل الكامل في `metadata` ويصدّر منه لاحقًا. |
| `usda-fdc-jsonl` | JSONL مربوط من `scripts/join-usda.ts` أو `usda-json-jsonl.ts` | `food_product` | لا يستنتج قيمة غذائية غائبة؛ يحفظ الوحدة والأساس كما وردا. |
| `anses-ciqual-xml` | أرشيف Ciqual ZIP الرسمي | `food_product` | يقرأ التركيب والثوابت؛ لا يفسّر `<`/`>` كقيمة مقاسة. |
| `uk-cofid-xlsx` | مصنّف CoFID الرسمي | `food_product` | يحفظ `Tr` و`N` كما هما، ولا يحوّلهما إلى صفر. |
| `pubchem-jsonl` | JSONL من `scripts/fetch-pubchem.ts` | `food_additive`, `cosmetic_ingredient` | معرّفات وخصائص فقط؛ لا يستورد التعليقات المساهمة. |
| `sccs-csv` / `fda-cosmetics-csv` | ملفات منسّقة موثّقة | `scientific_assessment`, `regulatory_limit`, `cosmetic_ingredient`, `reference` | لا يستنتج حكم سلامة من اسم المادة. |
| `efsa-openfoodtox-xlsx` | تصدير OpenFoodTox الرسمي | `scientific_assessment`, `toxicological_endpoint` | staging فقط؛ لا يرقّي السجلات تلقائيًا. |

## 7. تشغيل الاستيراد

```bash
# عرض المصادر وحالة كل مستورد
npm run ingest -- sources

# تحقق بلا قاعدة بيانات (تحليل + تحقق فقط)
npm run ingest -- ingest \
  --source open-food-facts \
  --file data/raw/openfoodfacts-products.jsonl \
  --version 2026-11 \
  --dry-run

# استيراد كامل (مصدر verified)
npm run ingest -- ingest \
  --source open-food-facts \
  --file data/raw/openfoodfacts-products.jsonl \
  --version 2026-11

# مصدر قيد المراجعة: staging فقط
npm run ingest -- ingest \
  --source eu-cosing \
  --file data/raw/cosing.csv \
  --version 2026-11
```

خيارات إضافية: `--staging-only` لفرض staging، `--force` لإعادة استيراد نفس البصمة، `--max-rows N` لاختبار سريع، و`--json` للملخص الآلي.

### 7.1 دورة التشغيل

1. **الحيازة:** يُنزَّل الملف يدويًا أو بسكربت مصدر إلى `data/raw/` (غير مُتتبَّع في Git).
2. **الحفظ:** لا يُعدَّل الملف الأصلي. تُحسب بصمة SHA-256 وتُسجَّل في `source_versions`.
3. **التحليل:** يقرأ المستورد الملف تدفقًا (streaming) دون تحميله كاملًا في الذاكرة.
4. **التحقق:** يرفض الصفوف ناقصة الحقول أو ذات القيم غير المسموحة، ويحفظ أسباب الرفض.
5. **التطبيع:** يوحّد الأسماء للمطابقة فقط، ويحفظ النص الأصلي للعرض.
6. **المرحلة:** تُكتب الصفوف في `staging_records` مع بصمة لكل صف.
7. **الترقية:** تُرقّى الصفوف الصالحة فقط، على دفعات قابلة للاستئناف، مع معاملة لكل دفعة.
8. **التسجيل:** يُحدَّث `data_import_logs` و`source_versions` بالعدّادات الفعلية.

إعادة تشغيل نفس الإصدار بنفس البصمة تُتخطى تلقائيًا ما لم يُستخدم `--force`. البصمة هي هوية النسخة، لا اسم الملف.

### 7.2 الاستئناف والفشل

- كل دفعة ترقية معاملة مستقلة. فشل صف واحد يُعلَّم `invalid` مع سبب، ولا يُسقط بقية الدفعة.
- إذا فشل التشغيل ككل، يُسجَّل `status = failed` مع `error_summary`، وتبقى الصفوف في staging.
- إعادة التشغيل تُنشئ `data_import_logs` جديدًا؛ السجلات القديمة تبقى للسجل.

### 7.3 مطابقة مراحل المواصفة

| المرحلة | التنفيذ في هذا المستودع |
|---|---|
| الحيازة (acquisition) | تنزيل يدوي/خارجي إلى `data/raw/`، وروابط المصدر في `sources.json`. |
| الحفظ (preservation) | الملف لا يُعدَّل؛ بصمة SHA-256 و`file_path` في `source_versions`. |
| التحليل (parse) | مستورد مستقل لكل مصدر في `ingestion/adapters/`، قراءة تدفقية. |
| التحقق (validate) | `ingestion/lib/validate.ts` + قيود المخطط + `NOT NULL`/`CHECK`. |
| التنظيف (clean) | `normalizeName`/`normalizeIdentifierValue` للمطابقة فقط، مع حفظ النص الأصلي. |
| الحل (resolve) | معرّف المادة: InChIKey/CAS/EC/PubChem/E/INS ثم الاسم المطبّع، دون تخمين. |
| المطابقة (reconcile) | الشروط المتعارضة تُحفظ صفوفًا منفصلة وتظهر في `v_regulatory_conflicts`. |
| إزالة التكرار (dedupe) | بصمة صف داخل الدفعة، وفهارس فريدة، وعرض `v_duplicate_substances` للمراجعة. |
| الإسناد (attribute) | `source_id`, `source_version_id`, `source_record_id`, `retrieved_at`, `source_document_id`. |
| فحوص الجودة | عروض `v_*` وتقرير `npm run quality`. |
| المرحلة (staging) | `staging_records` مع حالة وأسباب رفض. |
| الاستيراد المضبوط | `promoteStaging` على دفعات، مع تدقيق لكل تغيير. |

### 7.4 بذر قاعدة المعرفة وتصدير قواعد التقييم (البند 21.8)

المحركات لم تعد تقرأ ملفات JSON المنسّقة مباشرة. المسار الكامل:

```bash
export DATABASE_URL="postgres://miyar:secret@localhost:5432/miyar"

# بذر + تصدير بأمر واحد
npm run rules:refresh

# أو خطوة بخطوة
npm run kb:bundle     # يجمع src/database/*.json في data/raw/curated-kb.json
npm run kb:seed       # يطبّق المخطط ثم يستورد الحزمة عبر بوابة الترخيص وstaging
npm run rules:export  # يقرأ السجلات الموثقة ويكتب اللقطة الموقّعة
```

ماذا يحدث في كل خطوة:

| الخطوة | التفصيل |
|---|---|
| `kb:bundle` | يقرأ المراجع والإضافات والمكونات المنسّقة، ويكتب حزمة واحدة مع `kb_version`. |
| `kb:seed` | يطبّق `db/schema.sql` و`db/views.sql`، ثم يستورد الحزمة كمصدر `curated-kb`. كل سجل يحمل `source_record_id` وبصمة، و`verified` في الملف يُترجم إلى `manually_verified` في القاعدة فقط بعد مراجعة بشرية. |
| `rules:export` | يقرأ **فقط** `verification_state = 'manually_verified'` مع `metadata <> '{}'`، ويتحقق من أن الأعداد تطابق `src/database/meta.json`، ويوقف التصدير عند أي اختلاف. |

الملفات الناتجة في `src/database/generated/`:

| الملف | المحتوى | يُشحن للمتصفح؟ |
|---|---|---|
| `rules.json` | `meta`, `references`, `foodAdditives`, `cosmeticIngredients` مع `checksum` و`provenance` لكل سجل | نعم |
| `evidence.json` | `regulatoryLimits`, `scientificAssessments`, `toxicologicalEndpoints` | لا |
| `manifest.json` | الإصدار، بصمتا الملفين، العدّادات، ومرشح التحقق | لا (مرجع تدقيقي) |

- البصمة `sha256:` تُحسب فوق الحمولة كاملة قبل إضافة حقل `checksum`، ويعيد `npm run validate` حسابها ويفشل عند أي انحراف.
- التطبيق يتحقق عند التحميل من تطابق أعداد المراجع والإضافات والمكونات مع `meta`، ويرفض العمل على لقطة غير متسقة بدل عرض أرقام مضللة.
- اللقطة تُحفظ في Git لأن GitHub Pages ثابت ولا يملك قاعدة بيانات؛ تجديدها مسؤولية مشرف بعد البذر، وليست خطوة بناء تلقائية.

## 8. واجهة البحث (للقراءة فقط)

```bash
PORT=8787 DATABASE_URL=... npm run api
```

| المسار | الوصف |
|---|---|
| `GET /health` | فحص الاتصال. |
| `GET /api/search?q=...` | بحث المواد. يجرّب المعرّفات الدقيقة أولًا ثم البحث النصي. |
| `GET /api/substances/:id` | تفاصيل مادة: معرّفات، مرادفات، استخدام غذائي/تجميلي، حدود، تقييمات. |
| `GET /api/products/search?q=...&kind=food\|cosmetic\|all` | بحث المنتجات بالاسم أو العلامة. |
| `GET /api/products/food/:barcode` | منتج غذائي بباركود مطبّع. |
| `GET /api/products/cosmetic/:barcode` | منتج تجميلي بباركود مطبّع. |
| `GET /api/quality` | تقرير الجودة من العروض. |
| `GET /api/sources` | سجل المصادر وحالة الترخيص وآخر استيراد. |

### 8.1 ترتيب البحث

1. **معرّف دقيق:** CAS (مع تحقق رقم التحقق)، EC، رقم E، INS، `CID:`، InChIKey.
2. **تطابق معرّف مخزّن:** `substance_identifiers` أو الأعمدة الأساسية.
3. **بحث نصي:** `tsvector` ثم تشابه trigram على الاسم الإنجليزي والعربي والمرادفات.
4. **الوسم:** كل نتيجة تحمل `match: "exact"` أو `match: "fuzzy"`. النتيجة التقريبية لا تُعرض كهوية مؤكدة.

الحد الأقصى `limit=100`، والترقيم عبر `offset` و`nextOffset`. الاستعلامات مُعاملة (parameterized) ولا تُبنى بالنص. الواجهة عامة للقراءة فقط، مع حد طلبات بسيط في الذاكرة (120/دقيقة افتراضيًا) ورؤوس أمان أساسية. لا توجد مصادقة كتابة لأن الخادم لا يقبل الكتابة.

## 9. تقرير الجودة

```bash
npm run quality          # Markdown
npm run quality -- --json
```

كل رقم في التقرير يأتي من `v_quality_overview` و`v_quality_by_source` والجداول نفسها. قاعدة فارغة تُظهر أصفارًا. لا يوجد رقم ثابت أو مُقدَّر في الكود.

العروض المساعدة:

| العرض | المعنى |
|---|---|
| `v_quality_overview` | عدّادات عامة، مصادر موثقة، سجلات تنتظر التحقق، تكرارات محتملة، مواد بلا معرّفات، سجلات قديمة. |
| `v_quality_by_source` | آخر استيراد، النسخة الحالية، عدد النسخ، نجاح/فشل لكل مصدر. |
| `v_verified_source_records` | عدد السجلات التي يشير مصدرها إلى ترخيص `verified` (وليس عدد المصادر). |
| `food_ingredients` | نصوص مكونات الملصقات الغذائية كما وردت، بلا تفسير علمي. |
| `cosmetic_regulations` | الشروط التنظيمية ذات السياق التجميلي من `regulatory_limits`. |
| `v_duplicate_substances` | تكرار محتمل حسب CAS/EC/PubChem/InChIKey/المعرّفات. |
| `v_missing_identifiers` | مواد بلا أي معرّف. |
| `v_unverified_by_table` | إجمالي وغير مُراجَع لكل جدول. |
| `v_regulatory_conflicts` | شروط متعارضة لنفس المادة/الولاية/السياق. |
| `v_stale_records` | ما لم يُراجَع خلال 24 شهرًا. |
| `v_substance_search` | صف مادة مع معرّفاتها ومرادفاتها. |

### 9.1 مراقبة أداء الاستعلامات

```bash
npm run db:queries          # Markdown
npm run db:queries -- --json
```

يقرأ التقرير `pg_stat_database` و`pg_stat_user_tables` دائمًا، ويضيف أعلى 20 استعلامًا عند تفعيل `pg_stat_statements`:

```sql
-- postgresql.conf
shared_preload_libraries = 'pg_stat_statements'
pg_stat_statements.track = all
```

بعد إعادة تشغيل PostgreSQL:

```sql
CREATE EXTENSION IF NOT EXISTS pg_stat_statements;
```

بدون الامتداد يظل التقرير مفيدًا: يكشف المسح التسلسلي الكثيف، ونسبة إصابة الذاكرة المؤقتة، والاستعلامات التي تعمل أكثر من 30 ثانية. لا تُثبَّت الإحصاءات في Git ولا تُعرض للعامة.

## 10. النسخ الاحتياطي والاستعادة

```bash
DATABASE_URL=... BACKUP_DIR=/var/backups/miyar RETENTION_DAYS=30 npm run backup
```

- `pg_dump --format=custom --compress=9` مع SHA-256.
- الحذف التلقائي يقتصر على ملفات النمط `miyar-*.dump` و`miyar-*.dump.sha256` الأقدم من المدة.
- الاستعادة:

```bash
pg_restore --dbname="$DATABASE_URL" --clean --if-exists backups/miyar-20261129T020000Z.dump
```

## 11. الإصدار وإعادة الإنتاج

- إصدار مجموعة البيانات = `source_versions.version_label` + بصمة الملف.
- إصدار قواعد التقييم = `dataset_version` + `checksum` في `rules.json` و`manifest.json`؛ أي تغيير في سجل موثّق يغيّر البصمة.
- إصدار المنهجية يُسجَّل في وثائق المنهجية، وليس في صفوف البيانات.
- يمكن إعادة إنتاج أي استيراد من الملف الأصلي + المستورد + إصدار المخطط.
- لا يُعاد استخدام بيانات مصدر تغيّر ترخيصه: تُخفَّض حالته في السجل، وتُمنع الترقية التالية.

## 12. القيود الحالية

- شُغِّلت المخططات والاستيراد على PostgreSQL 16 داخل حاوية Podman، مع قاعدة حية تحوي 19,723 منتجًا غذائيًا و29,260 مكوّنًا تجميليًا. لا خادم إنتاج دائم أو نسخ احتياطي مجدول بعد.
- ملفات المصدر الأصلية محفوظة تحت `data/raw/` ومستبعدة من Git؛ اختبار المستوردات يستخدم صفوفًا اصطناعية، ولا يثبت صحة أعمدة تصدير قد تتغير.
- المستوردات المنفّذة تغطي USDA (SR/Foundation/FNDDS)، Ciqual، CoFID، CosIng، PubChem، SCCS، FDA. **USDA Branded غير مستورد**، و**Open Food Facts/Open Beauty Facts ليسا فهرسين مجمّعين**؛ الباركود يُبحث عند الطلب فقط. EFSA وJECFA في staging لشروط الترخيص. Codex GSFA وFAO/INFOODS وECHA محجوبة لعدم توفر توزيع آلي رسمي أو لردّ 403؛ CIR مرفوض لترخيصه، ولم تُستبدل بأي مصدر غير رسمي.
- استيراد آلي لا يستبدل سجلًا `manually_verified` أو `disputed`، ولا يوقظ `deprecated`؛ Attempts تُسجَّل في `audit_log` وتُحتسب «محفوظة دون استبدال».
- **البند 21.8 منفّذ:** محركات التقييم تقرأ `src/database/generated/rules.json` المولّد من PostgreSQL، وليس ملفات JSON المنسّقة مباشرة. التصدير يقتصر على `manually_verified`، ويحمل كل سجل `provenance`، واللقطة موقّعة ببصمة SHA-256 ويتحقق `npm run validate` منها.
- اللقطة المولّدة تُحفظ في Git؛ إذا تغيّرت القاعدة دون تشغيل `npm run rules:export` تبقى اللقطة قديمة، ولا توجد بعد مهمة CI تكتشف ذلك (CI لا يملك قاعدة بيانات).
- `evidence.json` يُصدَّر للتدقيق والخادم، لكن التطبيق الثابت لا يشحنه ولا يعرض الحدود أو التقييمات من جداول القاعدة بعد؛ واجهة المعرفة ما زالت تقرأ الحقول المتداخلة داخل سجلات `rules.json`.
- حالات التحقق في القاعدة أدق من ملف المصدر: `verified` في `src/database` يُخزَّن `manually_verified`، ولا يوجد مسار آلي يرقّي سجلًا من `unverified`.
- لا توجد مصادقة أو واجهة كتابة؛ الخادم للقراءة فقط.
- مراقبة الاستعلامات متاحة بأمر `npm run db:queries`، لكنها ليست مجدولة ولا تُصدَّر إلى نظام إنذار.
