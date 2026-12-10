// 高德逆地理 addressComponent 解析单元测试（node:test；跑：npx tsx --test scripts/amap-geo.test.ts）
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { parseAmapAddressComponent } from "../server/util";

describe("parseAmapAddressComponent", () => {
  it("区县优先：达川区", () => {
    const r = parseAmapAddressComponent({ province: "四川省", city: "达州市", district: "达川区", adcode: "511703" });
    assert.deepEqual(r, { district: "达川区", city: "达州", province: "四川省", adcode: "511703", label: "达川区" });
  });
  it("无区县时退到地级市（去尾市）", () => {
    const r = parseAmapAddressComponent({ province: "四川省", city: "成都市", district: "", adcode: "510100" });
    assert.equal(r?.label, "成都");
    assert.equal(r?.city, "成都");
    assert.equal(r?.adcode, "510100");
  });
  it("只有省时兜底", () => {
    const r = parseAmapAddressComponent({ province: "四川省", adcode: "510000" });
    assert.equal(r?.label, "四川省");
  });
  it("直辖市 city 为空数组时退到省", () => {
    const r = parseAmapAddressComponent({ province: "北京市", city: [], district: "朝阳区", adcode: "110105" });
    assert.equal(r?.label, "朝阳区");
    assert.equal(r?.city, "");
  });
  it("繁体區统一为区", () => {
    const r = parseAmapAddressComponent({ province: "四川省", city: "达州市", district: "达川區", adcode: "511703" });
    assert.equal(r?.label, "达川区");
  });
  it("空/缺失返回 null", () => {
    assert.equal(parseAmapAddressComponent(null), null);
    assert.equal(parseAmapAddressComponent(undefined), null);
    assert.equal(parseAmapAddressComponent({} as never), null);
  });
});
