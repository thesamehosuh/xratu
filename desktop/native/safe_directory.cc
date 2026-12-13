#define NOMINMAX
#include <algorithm>
#include <cerrno>
#include <cstring>
#include <filesystem>
#include <memory>
#include <node_api.h>
#include <stdexcept>
#include <stdio.h>
#include <string>
#include <vector>
#ifdef _WIN32
#include <windows.h>
#else
#include <dirent.h>
#include <fcntl.h>
#include <sys/stat.h>
#include <unistd.h>
#if defined(O_PATH)
constexpr int traversal = O_PATH;
#elif defined(O_SEARCH)
constexpr int traversal = O_SEARCH;
#else
constexpr int traversal = O_RDONLY;
#endif
#ifdef __linux__
#include <sys/syscall.h>
#endif
#endif

// Directory capabilities never accept a relative name containing a separator.
// On POSIX, all child operations use *at syscalls with the pinned descriptor.
// Windows holds each ancestor without write/delete sharing and rejects reparse
// points.
struct Directory {
  std::shared_ptr<Directory> parent;
#ifdef _WIN32
  HANDLE handle = INVALID_HANDLE_VALUE;
  std::filesystem::path path;
  ~Directory() {
    if (handle != INVALID_HANDLE_VALUE)
      CloseHandle(handle);
  }
#else
  int fd = -1;
  ~Directory() {
    if (fd >= 0)
      ::close(fd);
  }
#endif
};
using Ptr = std::shared_ptr<Directory>;
static void fail(const char *operation) {
#ifdef _WIN32
  throw std::runtime_error(std::string(operation) + " failed (Windows " +
                           std::to_string(GetLastError()) + ")");
#else
  throw std::runtime_error(std::string(operation) + ": " +
                           std::strerror(errno));
#endif
}
static void check(napi_status status) {
  if (status != napi_ok)
    throw std::runtime_error("Invalid filesystem argument");
}
static std::string string(napi_env env, napi_value value) {
  size_t n;
  check(napi_get_value_string_utf8(env, value, nullptr, 0, &n));
  std::vector<char> bytes(n + 1);
  check(napi_get_value_string_utf8(env, value, bytes.data(), bytes.size(), &n));
  std::string result(bytes.data(), n);
  if (result.find('\0') != std::string::npos)
    throw std::runtime_error("NUL in path");
  return result;
}
static std::string name(napi_env env, napi_value value) {
  auto s = string(env, value);
  if (s.empty() || s == "." || s == ".." ||
      s.find_first_of("/\\:") != std::string::npos)
    throw std::runtime_error("Invalid child name");
  return s;
}
static Ptr directory(napi_env env, napi_value value) {
  void *data;
  check(napi_get_value_external(env, value, &data));
  auto ptr = *static_cast<Ptr *>(data);
  if (!ptr)
    throw std::runtime_error("Directory is closed");
  return ptr;
}
static napi_value external(napi_env env, Ptr value) {
  napi_value result;
  check(napi_create_external(
      env, new Ptr(std::move(value)),
      [](napi_env, void *p, void *) { delete static_cast<Ptr *>(p); }, nullptr,
      &result));
  return result;
}
static napi_value text(napi_env env, const std::string &value) {
  napi_value result;
  check(napi_create_string_utf8(env, value.data(), value.size(), &result));
  return result;
}
static napi_value undefined(napi_env env) {
  napi_value result;
  check(napi_get_undefined(env, &result));
  return result;
}
#ifdef _WIN32
static Ptr openWindows(const std::filesystem::path &path,
                       DWORD sharing = FILE_SHARE_READ) {
  auto d = std::make_shared<Directory>();
  d->path = path;
  d->handle = CreateFileW(
      path.c_str(), FILE_LIST_DIRECTORY | FILE_READ_ATTRIBUTES, sharing,
      nullptr, OPEN_EXISTING,
      FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT, nullptr);
  if (d->handle == INVALID_HANDLE_VALUE)
    fail("Open directory");
  BY_HANDLE_FILE_INFORMATION info;
  if (!GetFileInformationByHandle(d->handle, &info))
    fail("Inspect directory");
  if (!(info.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY) ||
      (info.dwFileAttributes & FILE_ATTRIBUTE_REPARSE_POINT))
    throw std::runtime_error("Unsafe directory");
  return d;
}
#endif
static Ptr openChild(Ptr parent, const std::string &child, bool create) {
  auto d = std::make_shared<Directory>();
#ifdef _WIN32
  auto path = parent->path / std::filesystem::u8path(child);
  if (create && !CreateDirectoryW(path.c_str(), nullptr) &&
      GetLastError() != ERROR_ALREADY_EXISTS)
    fail("Create directory");
  d = openWindows(path);
#else
  if (create && mkdirat(parent->fd, child.c_str(), 0700) && errno != EEXIST)
    fail("Create directory");
  d->fd = openat(parent->fd, child.c_str(),
                 traversal | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC);
  if (d->fd < 0)
    fail("Open directory");
#endif
  d->parent = parent;
  return d;
}
#define BEGIN_ARGS(N)                                                          \
  size_t count = N;                                                            \
  napi_value args[N];                                                          \
  check(napi_get_cb_info(env, info, &count, args, nullptr, nullptr));          \
  if (count < N)                                                               \
  throw std::runtime_error("Missing filesystem argument")
#define END_CALL                                                               \
  catch (const std::exception &e) {                                            \
    napi_throw_error(env, nullptr, e.what());                                  \
    return nullptr;                                                            \
  }
static napi_value pin(napi_env env, napi_callback_info info) {
  try {
    BEGIN_ARGS(1);
    auto path = std::filesystem::u8path(string(env, args[0]));
    if (!path.is_absolute())
      throw std::runtime_error("Absolute directory required");
    Ptr d;
#ifdef _WIN32
    d = openWindows(path.root_path());
#else
    d = std::make_shared<Directory>();
    d->fd = open("/", traversal | O_DIRECTORY | O_CLOEXEC);
    if (d->fd < 0)
      fail("Open root");
#endif
    for (const auto &component : path.relative_path()) {
      auto part = component.u8string();
      if (part.empty() || part == ".")
        continue;
      if (part == "..")
        throw std::runtime_error("Parent traversal");
      d = openChild(d, part, false);
    }
    return external(env, d);
  }
  END_CALL
}
static napi_value child(napi_env env, napi_callback_info info) {
  try {
    BEGIN_ARGS(3);
    bool create;
    check(napi_get_value_bool(env, args[2], &create));
    return external(
        env, openChild(directory(env, args[0]), name(env, args[1]), create));
  }
  END_CALL
}
static napi_value closeDir(napi_env env, napi_callback_info info) {
  try {
    BEGIN_ARGS(1);
    void *ptr;
    check(napi_get_value_external(env, args[0], &ptr));
    static_cast<Ptr *>(ptr)->reset();
    return undefined(env);
  }
  END_CALL
}
static napi_value write(napi_env env, napi_callback_info info) {
  try {
    BEGIN_ARGS(4);
    auto dir = directory(env, args[0]);
    auto child = name(env, args[1]);
    void *data;
    size_t length;
    check(napi_get_buffer_info(env, args[2], &data, &length));
    bool executable;
    check(napi_get_value_bool(env, args[3], &executable));
#ifdef _WIN32
    auto file = dir->path / std::filesystem::u8path(child);
    HANDLE h = CreateFileW(file.c_str(), GENERIC_WRITE, 0, nullptr, CREATE_NEW,
                           FILE_ATTRIBUTE_NORMAL | FILE_FLAG_OPEN_REPARSE_POINT,
                           nullptr);
    if (h == INVALID_HANDLE_VALUE)
      fail("Create file");
    bool ok = true;
    size_t offset = 0;
    while (offset < length) {
      DWORD written = 0;
      if (!WriteFile(
              h, static_cast<char *>(data) + offset,
              static_cast<DWORD>(std::min(length - offset, size_t(65536))),
              &written, nullptr) ||
          !written) {
        ok = false;
        break;
      }
      offset += written;
    }
    if (ok)
      ok = FlushFileBuffers(h);
    CloseHandle(h);
    if (!ok)
      fail("Write file");
#else
    int fd = openat(dir->fd, child.c_str(),
                    O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW | O_CLOEXEC,
                    executable ? 0700 : 0600);
    if (fd < 0)
      fail("Create file");
    bool ok = true;
    size_t offset = 0;
    while (offset < length) {
      auto n = ::write(fd, static_cast<char *>(data) + offset, length - offset);
      if (n < 0 && errno == EINTR)
        continue;
      if (n <= 0) {
        ok = false;
        break;
      }
      offset += n;
    }
    if (ok)
      ok = fsync(fd) == 0;
    ::close(fd);
    if (!ok)
      fail("Write file");
#endif
    return undefined(env);
  }
  END_CALL
}
static napi_value read(napi_env env, napi_callback_info info) {
  try {
    BEGIN_ARGS(3);
    auto dir = directory(env, args[0]);
    auto child = name(env, args[1]);
    uint32_t limit;
    check(napi_get_value_uint32(env, args[2], &limit));
    if (limit > 32 * 1024 * 1024)
      throw std::runtime_error("Invalid read limit");
    std::vector<char> bytes;
    char chunk[65536];
    bool ok = true;
#ifdef _WIN32
    auto file = dir->path / std::filesystem::u8path(child);
    HANDLE h =
        CreateFileW(file.c_str(), GENERIC_READ, FILE_SHARE_READ, nullptr,
                    OPEN_EXISTING, FILE_FLAG_OPEN_REPARSE_POINT, nullptr);
    if (h == INVALID_HANDLE_VALUE)
      fail("Open file");
    BY_HANDLE_FILE_INFORMATION st;
    if (!GetFileInformationByHandle(h, &st) ||
        (st.dwFileAttributes &
         (FILE_ATTRIBUTE_DIRECTORY | FILE_ATTRIBUTE_REPARSE_POINT))) {
      CloseHandle(h);
      throw std::runtime_error("Unsafe file");
    }
    while (bytes.size() <= limit) {
      DWORD n = 0;
      if (!ReadFile(
              h, chunk,
              std::min(DWORD(sizeof(chunk)), DWORD(limit + 1 - bytes.size())),
              &n, nullptr)) {
        ok = false;
        break;
      }
      if (!n)
        break;
      bytes.insert(bytes.end(), chunk, chunk + n);
    }
    CloseHandle(h);
#else
    int fd = openat(dir->fd, child.c_str(),
                    O_RDONLY | O_NOFOLLOW | O_NONBLOCK | O_CLOEXEC);
    if (fd < 0)
      fail("Open file");
    struct stat st;
    if (fstat(fd, &st) || !S_ISREG(st.st_mode)) {
      ::close(fd);
      throw std::runtime_error("Unsafe file");
    }
    while (bytes.size() <= limit) {
      auto n = ::read(
          fd, chunk, std::min(sizeof(chunk), size_t(limit + 1 - bytes.size())));
      if (n < 0 && errno == EINTR)
        continue;
      if (n < 0) {
        ok = false;
        break;
      }
      if (!n)
        break;
      bytes.insert(bytes.end(), chunk, chunk + n);
    }
    ::close(fd);
#endif
    if (!ok)
      fail("Read file");
    if (bytes.size() > limit)
      throw std::runtime_error("File exceeds limit");
    napi_value result;
    check(napi_create_buffer_copy(env, bytes.size(), bytes.data(), nullptr,
                                  &result));
    return result;
  }
  END_CALL
}
static napi_value list(napi_env env, napi_callback_info info) {
  try {
    BEGIN_ARGS(1);
    auto d = directory(env, args[0]);
    napi_value result;
    check(napi_create_array(env, &result));
    uint32_t index = 0;
    auto add = [&](const std::string &name, const char *type, int executable = -1) {
      if (name == "." || name == "..")
        return;
      napi_value item;
      check(napi_create_object(env, &item));
      check(napi_set_named_property(env, item, "name", text(env, name)));
      check(napi_set_named_property(env, item, "type", text(env, type)));
      if (executable >= 0) {
        napi_value flag;
        check(napi_get_boolean(env, executable != 0, &flag));
        check(napi_set_named_property(env, item, "executable", flag));
      }
      check(napi_set_element(env, result, index++, item));
    };
#ifdef _WIN32
    WIN32_FIND_DATAW entry;
    HANDLE h = FindFirstFileW((d->path / L"*").c_str(), &entry);
    if (h == INVALID_HANDLE_VALUE) {
      if (GetLastError() == ERROR_FILE_NOT_FOUND)
        return result;
      fail("List directory");
    }
    do {
      add(std::filesystem::path(entry.cFileName).u8string(),
          entry.dwFileAttributes & FILE_ATTRIBUTE_REPARSE_POINT ? "link"
          : entry.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY   ? "directory"
                                                                : "file");
    } while (FindNextFileW(h, &entry));
    DWORD error = GetLastError();
    FindClose(h);
    if (error != ERROR_NO_MORE_FILES)
      fail("List directory");
#else
    int fd = openat(d->fd, ".", O_RDONLY | O_DIRECTORY | O_CLOEXEC);
    if (fd < 0)
      fail("List directory");
    DIR *stream = fdopendir(fd);
    if (!stream) {
      ::close(fd);
      fail("List directory");
    }
    errno = 0;
    while (auto entry = readdir(stream)) {
      struct stat st;
      if (fstatat(d->fd, entry->d_name, &st, AT_SYMLINK_NOFOLLOW)) {
        closedir(stream);
        fail("Inspect child");
      }
      add(entry->d_name, S_ISLNK(st.st_mode)   ? "link"
                         : S_ISDIR(st.st_mode) ? "directory"
                         : S_ISREG(st.st_mode) ? "file"
                                               : "other", st.st_mode & 0111);
      errno = 0;
    }
    int error = errno;
    closedir(stream);
    if (error)
      throw std::runtime_error("List directory failed");
#endif
    return result;
  }
  END_CALL
}
static napi_value move(napi_env env, napi_callback_info info) {
  try {
    BEGIN_ARGS(4);
    auto from = directory(env, args[0]);
    auto source = name(env, args[1]);
    auto to = directory(env, args[2]);
    auto dest = name(env, args[3]);
#ifdef _WIN32
    if (from != to)
      throw std::runtime_error("Rename requires the same pinned parent");
    auto sourcePin = std::make_shared<Directory>();
    sourcePin->handle = CreateFileW(
        (from->path / std::filesystem::u8path(source)).c_str(),
        DELETE | FILE_READ_ATTRIBUTES, FILE_SHARE_READ, nullptr, OPEN_EXISTING,
        FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT, nullptr);
    if (sourcePin->handle == INVALID_HANDLE_VALUE)
      fail("Open rename source");
    BY_HANDLE_FILE_INFORMATION attributes;
    if (!GetFileInformationByHandle(sourcePin->handle, &attributes) ||
        !(attributes.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY) ||
        (attributes.dwFileAttributes & FILE_ATTRIBUTE_REPARSE_POINT))
      throw std::runtime_error("Unsafe rename source");
    // All destination ancestors remain pinned against reparse/rename. Win32's
    // FileRenameInfo rejects a non-null RootDirectory on supported Windows
    // hosts, so supply the full path while retaining those ancestor handles.
    auto destination = (to->path / std::filesystem::u8path(dest)).wstring();
    std::vector<char> storage(sizeof(FILE_RENAME_INFO) +
                              destination.size() * sizeof(wchar_t));
    auto rename = reinterpret_cast<FILE_RENAME_INFO *>(storage.data());
    rename->ReplaceIfExists = FALSE;
    rename->RootDirectory = nullptr;
    rename->FileNameLength =
        static_cast<DWORD>(destination.size() * sizeof(wchar_t));
    memcpy(rename->FileName, destination.data(), rename->FileNameLength);
    // NTFS opens the destination parent for add access during rename. Allow
    // write sharing only for that operation. Overlap the two parent handles
    // so the parent is never movable, and hold the source against deletion
    // so its parent cannot become empty and be converted to a junction.
    auto shared = openWindows(to->path, FILE_SHARE_READ | FILE_SHARE_WRITE);
    std::swap(to->handle, shared->handle);
    shared.reset();
    BOOL moved =
        SetFileInformationByHandle(sourcePin->handle, FileRenameInfo, rename,
                                   static_cast<DWORD>(storage.size()));
    DWORD error = GetLastError();
    auto restored = openWindows(to->path);
    std::swap(to->handle, restored->handle);
    if (!moved) {
      SetLastError(error);
      fail("Move directory");
    }
#elif defined(__linux__)
    if (syscall(SYS_renameat2, from->fd, source.c_str(), to->fd, dest.c_str(),
                1))
      fail("Move directory");
#elif defined(__APPLE__)
    if (renameatx_np(from->fd, source.c_str(), to->fd, dest.c_str(),
                     RENAME_EXCL))
      fail("Move directory");
#else
    throw std::runtime_error("Atomic exclusive rename unavailable");
#endif
    return undefined(env);
  }
  END_CALL
}
static napi_value init(napi_env env, napi_value exports) {
  napi_property_descriptor methods[] = {
      {"pin", nullptr, pin, nullptr, nullptr, nullptr, napi_default, nullptr},
      {"child", nullptr, child, nullptr, nullptr, nullptr, napi_default,
       nullptr},
      {"close", nullptr, closeDir, nullptr, nullptr, nullptr, napi_default,
       nullptr},
      {"write", nullptr, write, nullptr, nullptr, nullptr, napi_default,
       nullptr},
      {"read", nullptr, read, nullptr, nullptr, nullptr, napi_default, nullptr},
      {"list", nullptr, list, nullptr, nullptr, nullptr, napi_default, nullptr},
      {"move", nullptr, move, nullptr, nullptr, nullptr, napi_default,
       nullptr}};
  napi_define_properties(env, exports, sizeof(methods) / sizeof(methods[0]),
                         methods);
  return exports;
}
NAPI_MODULE(NODE_GYP_MODULE_NAME, init)
