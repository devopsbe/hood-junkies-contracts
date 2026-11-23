// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

/**
 * @title SaleSplitter
 * @notice Immutable receiver for OpenSea Studio drop earnings.
 *         Studio pays this contract. OpenSea keeps 10% before that.
 *         Of what arrives: 17.5% Glyph, 17.5% Uncle B, 5% Ogbe, 30% treasury.
 *         The Furnace receives the remainder, including dust.
 */
contract SaleSplitter {
    uint256 public constant BPS = 10_000;
    uint256 public constant GLYPH_BPS = 1_750;
    uint256 public constant UNCLE_BPS = 1_750;
    uint256 public constant OGBE_BPS = 500;
    uint256 public constant TREASURY_BPS = 3_000;

    address payable public immutable glyph;
    address payable public immutable uncleB;
    address payable public immutable ogbe;
    address payable public immutable treasury;
    address payable public immutable furnace;

    /// @dev Each send gets this much gas. Enough for a wallet or the Furnace, not enough to grief a mint.
    uint256 public constant SEND_GAS = 100_000;
    /// @notice ETH held back for a payee whose address refused it.
    mapping(address => uint256) public owed;

    event PaymentDeferred(address indexed payee, uint256 amount);
    event Claimed(address indexed payee, address indexed to, uint256 amount);

    error ZeroAddress();
    error PaymentFailed();
    error NotPayee();
    error NothingOwed();

    constructor(address _glyph, address _uncleB, address _ogbe, address _treasury, address _furnace) {
        if (
            _glyph == address(0) ||
            _uncleB == address(0) ||
            _ogbe == address(0) ||
            _treasury == address(0) ||
            _furnace == address(0)
        ) revert ZeroAddress();
        glyph = payable(_glyph);
        uncleB = payable(_uncleB);
        ogbe = payable(_ogbe);
        treasury = payable(_treasury);
        furnace = payable(_furnace);
    }

    receive() external payable {
        uint256 value = msg.value;
        uint256 glyphAmt = (value * GLYPH_BPS) / BPS;
        uint256 uncleAmt = (value * UNCLE_BPS) / BPS;
        uint256 ogbeAmt = (value * OGBE_BPS) / BPS;
        uint256 treasuryAmt = (value * TREASURY_BPS) / BPS;
        uint256 furnaceAmt = value - glyphAmt - uncleAmt - ogbeAmt - treasuryAmt;
        _send(glyph, glyphAmt);
        _send(uncleB, uncleAmt);
        _send(ogbe, ogbeAmt);
        _send(treasury, treasuryAmt);
        _send(furnace, furnaceAmt);
    }

    /// @notice Collect a held-back payment. The payee may send it anywhere. Anyone else may only
    ///         push it to the payee, which is how the Furnace's share gets retried.
    function claim(address payee, address payable to) external {
        if (to == address(0)) revert ZeroAddress();
        if (msg.sender != payee && to != payee) revert NotPayee();
        uint256 amount = owed[payee];
        if (amount == 0) revert NothingOwed();
        owed[payee] = 0;
        (bool ok, ) = to.call{value: amount}("");
        if (!ok) revert PaymentFailed();
        emit Claimed(payee, to, amount);
    }

    /// @dev A payee that rejects ETH must not block the sale: hold its share for `claim`.
    function _send(address payable to, uint256 amount) internal {
        if (amount == 0) return;
        (bool ok, ) = to.call{value: amount, gas: SEND_GAS}("");
        if (!ok) {
            owed[to] += amount;
            emit PaymentDeferred(to, amount);
        }
    }
}
