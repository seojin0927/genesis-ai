import { describe, expect, it } from "vitest";
import { resolveQualityTier } from "../qualityTier";

describe("QualityTier Resolution", () => {
  it("should classify small scope but full quality as elite", () => {
    // "작은" (small), "간단한" (simple) should not downgrade to spike
    expect(resolveQualityTier("이 모달창에 작은 버튼 하나 추가해줘", "implement")).toBe("elite");
    expect(resolveQualityTier("간단한 로그인 페이지 구현", "implement")).toBe("elite");
    expect(resolveQualityTier("UI를 아주 조금 변경하고 새로 만들어", "implement")).toBe("elite");
  });

  it("should classify explicit spike requests as spike", () => {
    expect(resolveQualityTier("최소한으로 로그인 기능 spike 해줘", "implement")).toBe("spike");
    expect(resolveQualityTier("미니멀하게 작성해", "implement")).toBe("spike");
    expect(resolveQualityTier("최소 구현만 해", "implement")).toBe("spike");
    expect(resolveQualityTier("이 기능 프로토타입 만 만들어봐", "implement")).toBe("spike");
    expect(resolveQualityTier("minimal impl required", "implement")).toBe("spike");
  });

  it("should classify non-implement intents as product", () => {
    expect(resolveQualityTier("버튼 색상 변경해", "edit")).toBe("product");
    expect(resolveQualityTier("이 버그 고쳐줘", "debug")).toBe("product");
    expect(resolveQualityTier("리팩토링 해줘", "refactor")).toBe("product");
  });
});
