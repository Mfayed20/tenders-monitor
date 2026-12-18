import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { matchTender } from "../src/keywords.js";

const CLIMATECH_TITLES = [
  "توريد وتركيب شاحن سياره كهربائي",
  "توريد شواحن سيارات كهربائية لمقر الوزارة",
  "توريد وتركيب محطات شحن للسيارات الكهربائية",
  "إنشاء محطات الشحن الكهربائي بمواقف المستشفى",
  "تأمين شواحن للمركبات الكهربائية",
  "توريد وتركيب وتشغيل نقاط شحن المركبات الكهربائية",
  "مشروع الشحن الكهربائي للمركبات",
  "توريد شاحن للسيارات الكهربائيه",
  "توريد سيارات كهربائية",
  "تأمين مركبات كهربائيه مع الشواحن",
  "Supply and installation of EV chargers",
  "Supply of electric vehicle charging stations at King Fahd hospital",
  "EV-charging infrastructure for staff parking",
  "Installation of DC fast chargers",
  "Procurement of electric vehicles for the municipality",
  "Supply of chargers for electric vehicles",
  "EV charging station including 1500 kVA transformer and substation works",
  "أعمال تأسيس منافذ لشواحن السيارات الكهربائية تعمل بنظام الطاقة الشمسية",
  "توريد شواحن للشاحنات الكهربائية",
  "تهيئة البنية التحتية للشواحن الكهربائية بقيادة القوات بالرياض المرحلة الأولى",
  "توريد عربات كهربائية لرئاسة أمن الدولة",
  "ﺗﻮرﻳﺪ ﺷﻮاﺣﻦ ﺳﻴﺎرات ﻛﻬﺮﺑﺎﺋﻴﺔ", // Arabic presentation forms seen in live Etimad titles
  "توريد وتركيب لوحة كهربائية (خاصة بشواحن السيارات كهربائية) بمستشفى قوى الأمن بمكة المكرمة",
  "H-AH-HR422309 Supply of wall-mounted charging stations with integrated charging cables in the rest area of King Abdulaziz Hospital in Al-Ahsa",
  "Providing and Installing Tires and Batteries for University Electric Vehicles (Golf)",
];

const NOT_CLIMATECH_TITLES = [
  "توريد مواد كهربائية",
  "توريد شواحن أجهزة لاسلكي",
  "توريد شاحن جوال",
  "شحن البضائع ونقلها إلى مستودعات الوزارة",
  "خدمات الشحن والتخليص الجمركي",
  "Supply of mobile phone chargers",
  "Battery energy storage system with substation and transformer upgrade",
  "Electric Motor Repair",
  "تركيب مولدات كهربائية",
  "توريد مولدات كهربائية مركز التموين البحري بالاسطول الشرقي",
  "Freight charges and shipping services",
  "أعمال خرط ولحام قطع ومكائن معدات الشاحنات والسيارات لبلدية محافظة البدائع", // trucks, not chargers
  "صيانة شاحنة نقل وسيارات البلدية",
  "Supply of laptop charger with smart charging",
  "Supply of mobile charger with fast charging",
  "MOBILE PHONE CHARGING",
  "نقل وشحن مركبات", // vehicle transport
];

describe("real-world Climatech keyword coverage (PR #16 & #17 parity)", () => {
  for (const title of CLIMATECH_TITLES) {
    it(`matches Climatech: ${title}`, () => {
      const result = matchTender(title);
      assert.equal(result.matched, true, JSON.stringify(result));
      assert.ok(result.company === "Climatech" || result.company === "Both", JSON.stringify(result));
    });
  }

  for (const title of NOT_CLIMATECH_TITLES) {
    it(`excludes non-Climatech: ${title}`, () => {
      const result = matchTender(title);
      assert.ok(result.company !== "Climatech" && result.company !== "Both", JSON.stringify(result));
    });
  }
});
