// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import "@openzeppelin/contracts/utils/ReentrancyGuard.sol";

interface IStakingPayout {
    function tokenStaker(uint256 tokenId) external view returns (address);
}

/// @title CommunityPot
/// @notice Streams one Robinhood stock token to staked Junkies, equal per NFT, over 7 days.
///         Pays raw token units. Splits and dividends show up in the token's uiMultiplier, not here.
contract CommunityPot is ReentrancyGuard {
    using SafeERC20 for IERC20;

    uint256 public constant DURATION = 7 days;

    IERC20 public immutable stock;
    address public immutable staking;
    address public immutable furnace;

    uint256 public totalStaked;
    uint256 public rewardRate;
    uint256 public periodFinish;
    uint256 public lastUpdateTime;
    uint256 public rewardPerTokenStored;
    uint256 public undistributed;

    mapping(uint256 => bool) public active;
    mapping(uint256 => uint256) public paid;
    mapping(uint256 => uint256) public owed;

    event Funded(uint256 amount, uint256 rewardRate);
    event Claimed(uint256 indexed tokenId, address indexed to, uint256 amount);

    error NotStaking();
    error NotFurnace();
    error NotStaker();

    constructor(address _stock, address _staking, address _furnace) {
        stock = IERC20(_stock);
        staking = _staking;
        furnace = _furnace;
    }

    function fund(uint256 amount) external {
        if (msg.sender != furnace) revert NotFurnace();
        stock.safeTransferFrom(msg.sender, address(this), amount);
        _notify(amount);
    }

    function onStake(uint256 tokenId) external {
        if (msg.sender != staking) revert NotStaking();
        _checkpoint(tokenId);
        if (active[tokenId]) return;
        active[tokenId] = true;
        paid[tokenId] = rewardPerTokenStored;
        totalStaked += 1;
        if (totalStaked == 1 && undistributed > 0) {
            uint256 parked = undistributed;
            undistributed = 0;
            _notify(parked);
        }
    }

    /// @dev Settles and pays whatever this Junkie has earned, then drops them from the index.
    function onUnstake(uint256 tokenId, address to) external nonReentrant {
        if (msg.sender != staking) revert NotStaking();
        _checkpoint(tokenId);
        if (active[tokenId]) {
            active[tokenId] = false;
            totalStaked -= 1;
        }
        _pay(tokenId, to);
    }

    function claim(uint256 tokenId) external nonReentrant {
        if (IStakingPayout(staking).tokenStaker(tokenId) != msg.sender) revert NotStaker();
        _checkpoint(tokenId);
        _pay(tokenId, msg.sender);
    }

    function earned(uint256 tokenId) public view returns (uint256) {
        uint256 bal = owed[tokenId];
        if (!active[tokenId]) return bal;
        return bal + (rewardPerToken() - paid[tokenId]) / 1e18;
    }

    function rewardPerToken() public view returns (uint256) {
        if (totalStaked == 0) return rewardPerTokenStored;
        return rewardPerTokenStored + ((lastTime() - lastUpdateTime) * rewardRate * 1e18) / totalStaked;
    }

    function lastTime() public view returns (uint256) {
        return block.timestamp < periodFinish ? block.timestamp : periodFinish;
    }

    function _checkpoint(uint256 tokenId) internal {
        rewardPerTokenStored = rewardPerToken();
        lastUpdateTime = lastTime();
        owed[tokenId] = earned(tokenId);
        paid[tokenId] = rewardPerTokenStored;
    }

    function _notify(uint256 amount) internal {
        rewardPerTokenStored = rewardPerToken();
        lastUpdateTime = lastTime();
        if (totalStaked == 0) {
            undistributed += amount;
            emit Funded(amount, rewardRate);
            return;
        }
        uint256 remaining = periodFinish > block.timestamp ? periodFinish - block.timestamp : 0;
        rewardRate = (amount + remaining * rewardRate) / DURATION;
        lastUpdateTime = block.timestamp;
        periodFinish = block.timestamp + DURATION;
        emit Funded(amount, rewardRate);
    }

    function _pay(uint256 tokenId, address to) internal {
        uint256 amount = owed[tokenId];
        if (amount == 0) return;
        owed[tokenId] = 0;
        stock.safeTransfer(to, amount);
        emit Claimed(tokenId, to, amount);
    }
}
