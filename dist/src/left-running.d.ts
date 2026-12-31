/** A process's program (the basename of its executable) and argument words, an empty argument (two spaces in `ps`) as `""`. `xcrun` is read as the tool it runs. */
export declare function programOf(command: string): {
    name: string;
    args: string[];
};
/** What the commands of one job's tree say: the tool that keeps it running, whether it is only fetching over ssh, or neither. */
export declare function leftRunning(commands: string[]): {
    tool?: {
        why: string;
        service: boolean;
    };
    fetching: boolean;
};
