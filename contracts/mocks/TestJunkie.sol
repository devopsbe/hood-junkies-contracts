// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import "@openzeppelin/contracts/token/ERC721/ERC721.sol";
import "@openzeppelin/contracts/token/ERC721/extensions/ERC721Enumerable.sol";
import "@openzeppelin/contracts/utils/Base64.sol";
import "@openzeppelin/contracts/utils/Strings.sol";

/// @notice Disposable ERC-721 for bulk-send tests. Not for mainnet.
contract TestJunkie is ERC721Enumerable {
    using Strings for uint256;

    uint256 public constant MAX_SUPPLY = 1000;

    address public owner;
    uint256 private _nextId = 1;

    error NotOwner();
    error ZeroCount();
    error MaxSupplyReached();

    modifier onlyOwner() {
        if (msg.sender != owner) revert NotOwner();
        _;
    }

    constructor() ERC721("Test Junkie", "tJUNKIE") {
        owner = msg.sender;
    }

    function mint(address to, uint256 count) external onlyOwner {
        if (count == 0) revert ZeroCount();
        if (_nextId + count - 1 > MAX_SUPPLY) revert MaxSupplyReached();
        for (uint256 i = 0; i < count; i++) {
            _safeMint(to, _nextId++);
        }
    }

    function totalMinted() external view returns (uint256) {
        return _nextId - 1;
    }

    function tokenURI(uint256 tokenId) public view override returns (string memory) {
        _requireOwned(tokenId);
        string memory id = tokenId.toString();
        string memory svg = string.concat(
            '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 400 400">',
            '<rect width="400" height="400" fill="#111111"/>',
            '<text x="50%" y="42%" text-anchor="middle" fill="#ffcc00" font-size="28" font-family="monospace">TEST JUNKIE</text>',
            '<text x="50%" y="58%" text-anchor="middle" fill="#ffffff" font-size="48" font-family="monospace">#',
            id,
            "</text></svg>"
        );
        string memory json = string.concat(
            '{"name":"Test Junkie #',
            id,
            '","description":"Test NFT for bulk-send tooling.","image":"data:image/svg+xml;base64,',
            Base64.encode(bytes(svg)),
            '"}'
        );
        return string.concat("data:application/json;base64,", Base64.encode(bytes(json)));
    }
}
