#import <Foundation/Foundation.h>

BOOL isUUID(id value);
NSString *requestToken(NSURL *url, NSString *senderId);
NSURL *installedParent(NSURL *sender, NSArray<NSURL *> *directories, NSString *bundleName);
int connectParent(NSString *token, NSURL *parentExecutable);
BOOL writeData(int fd, NSData *data);
NSDictionary *readRequest(int fd, NSString *token);
