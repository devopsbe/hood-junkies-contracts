const { expect } = require("chai");
const { priceIsSteady } = require("../scripts/keeper");

describe("Keeper TWAP guard", function () {
  it("stokes with no history and when the average holds near the median", function () {
    expect(priceIsSteady([], 5_000n, 5)).to.equal(true);
    expect(priceIsSteady([10_000n, 9_900n, 10_100n], 9_600n, 5)).to.equal(true);
  });

  it("skips when a short push drags the average under the 6-hour median", function () {
    const history = Array(300).fill(10_000n).concat(Array(30).fill(4_000n));
    expect(priceIsSteady(history, 4_000n, 5)).to.equal(false);
  });

  it("stokes once a real drop has become the median", function () {
    const history = Array(100).fill(10_000n).concat(Array(260).fill(4_000n));
    expect(priceIsSteady(history, 4_000n, 5)).to.equal(true);
  });
});
