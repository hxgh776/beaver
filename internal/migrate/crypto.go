package migrate

import (
	"crypto/aes"
	"crypto/cipher"
	"crypto/pbkdf2"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"errors"
	"fmt"
)

const (
	kdfName       = "pbkdf2-sha256"
	kdfIterations = 200000
	aesKeyBytes   = 32
	saltBytes     = 16
)

// ErrWrongPassword 表示压缩包密码错误或密文已损坏。
var ErrWrongPassword = errors.New("压缩包密码不正确或文件已损坏")

type cryptoParams struct {
	KDF        string `json:"kdf,omitempty"`
	Iterations int    `json:"iterations,omitempty"`
	Salt       string `json:"salt,omitempty"`
	Nonce      string `json:"nonce,omitempty"`
}

func encryptBytes(plain []byte, password string) ([]byte, cryptoParams, error) {
	salt := make([]byte, saltBytes)
	if _, err := rand.Read(salt); err != nil {
		return nil, cryptoParams{}, err
	}
	key, err := pbkdf2.Key(sha256.New, password, salt, kdfIterations, aesKeyBytes)
	if err != nil {
		return nil, cryptoParams{}, fmt.Errorf("派生加密密钥失败: %w", err)
	}
	block, err := aes.NewCipher(key)
	if err != nil {
		return nil, cryptoParams{}, err
	}
	gcm, err := cipher.NewGCM(block)
	if err != nil {
		return nil, cryptoParams{}, err
	}
	nonce := make([]byte, gcm.NonceSize())
	if _, err := rand.Read(nonce); err != nil {
		return nil, cryptoParams{}, err
	}
	sealed := gcm.Seal(nil, nonce, plain, nil)
	return sealed, cryptoParams{
		KDF:        kdfName,
		Iterations: kdfIterations,
		Salt:       base64.StdEncoding.EncodeToString(salt),
		Nonce:      base64.StdEncoding.EncodeToString(nonce),
	}, nil
}

func decryptBytes(ciphertext []byte, password string, p cryptoParams) ([]byte, error) {
	if p.KDF != "" && p.KDF != kdfName {
		return nil, fmt.Errorf("不支持的加密算法: %s", p.KDF)
	}
	iters := p.Iterations
	if iters < 10000 || iters > 5_000_000 {
		iters = kdfIterations
	}
	salt, err := base64.StdEncoding.DecodeString(p.Salt)
	if err != nil || len(salt) == 0 {
		return nil, ErrWrongPassword
	}
	nonce, err := base64.StdEncoding.DecodeString(p.Nonce)
	if err != nil || len(nonce) == 0 {
		return nil, ErrWrongPassword
	}
	key, err := pbkdf2.Key(sha256.New, password, salt, iters, aesKeyBytes)
	if err != nil {
		return nil, err
	}
	block, err := aes.NewCipher(key)
	if err != nil {
		return nil, err
	}
	gcm, err := cipher.NewGCM(block)
	if err != nil {
		return nil, err
	}
	if len(nonce) != gcm.NonceSize() {
		return nil, ErrWrongPassword
	}
	plain, err := gcm.Open(nil, nonce, ciphertext, nil)
	if err != nil {
		return nil, ErrWrongPassword
	}
	return plain, nil
}
